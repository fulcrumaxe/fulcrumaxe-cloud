import { withRootTrust } from "../helpers/fakeSandboxHost.js";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { listenOnSocket } from "../../src/vm/egress/proxy.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli.js";
import type { InstallCapture } from "../../src/daemon/engineKit.js";
import { setupHandlerFor } from "../../src/setup/projectSetup.js";
import { unixSocketFilter } from "../../src/sandbox/checkSeccomp.js";
import { USER_RUNTIME_ROOT } from "../../src/sandbox/hostSandbox.js";
import { createSandboxHost } from "../../src/sandbox/probeHost.js";
import { CLOSE_EXTRA_FDS } from "../../src/sandbox/serviceSandbox.js";
import { APPARMOR_BWRAP_PROFILE, APPARMOR_BWRAP_SENTENCE, NESTED_INNER_ARGS } from "../../src/sandbox/nestedProbe.js";
import { UBUNTU_PROFILE_PATH } from "../../src/sandbox/sandboxFix.js";
import { createHostGuest, createHostSetupVm, HostGuestRefused, type HostGuestDeps } from "../../src/setup/hostGuest.js";
import { guestEnvOf } from "../../src/vm/sandboxd/guestEnv.js";
import { socketTmpRoot } from "../helpers/tmpRoot.js";
import { COPY_DIR, COPY_PATH } from "../../src/setup/bwrapCopy.js";
import { RECORD_PATH } from "../../src/setup/bwrapCopyApply.js";
import { sha, World } from "../helpers/bwrapCopyWorld.js";
import { acceptAllTrust, closedDir, scratchTrust } from "../helpers/userTrust.js";

/**
 * D#845 ON-8e, the host guest without a real sandbox: what it asks the process start to run (the rules, the environment, the wrapper), what it refuses, and how it keeps files below its root. The real bubblewrap
 * suite is `hostGuest.bwrap.test.ts`.
 */
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Started {
  tool: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  feed?: Buffer;
  /** The highest descriptor the closer in front of the command keeps. */
  keep?: number;
}

/** The closer's python3 the world hands in; `start` takes the closer's words off again so a test reads the command it started. */
const CLOSER_PYTHON = "/opt/fictional/python3";

function world(options: { code?: number | null; chunks?: Array<["stdout" | "stderr", Buffer]>; platform?: NodeJS.Platform; selfCommand?: string[]; nested?: { code: number | null; tail: string } } = {}) {
  const base = mkdtempSync(path.join(socketTmpRoot(), "fxhgu-"));
  roots.push(base);
  const home = path.join(base, "home");
  const stateDir = path.join(home, ".fx-runner");
  const binDir = path.join(base, "bin");
  const jobsRoot = path.join(base, "jobs");
  for (const dir of [home, stateDir, binDir]) mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(binDir, "x"));
  const bwrap = path.join(binDir, "bwrap");
  const socat = path.join(binDir, "socat");
  for (const tool of [bwrap, socat]) {
    writeFileSync(tool, "#!/bin/sh\n");
    chmodSync(tool, 0o755);
  }
  const started: Started[] = [];
  /** The runs of the nested-layer test (outer bubblewrap, inner bubblewrap, `true`): the guest asks it once before it starts a command, and it is kept apart from what a command is started with. */
  const probes: Array<{ tool: string; args: string[]; env: Record<string, string> }> = [];
  const start: InstallCapture = async (tool, args, env, cwd, _limit, _tail, _signal, feed, _onLine, onData) => {
    if (args.join("\0").includes(NESTED_INNER_ARGS.join("\0"))) {
      probes.push({ tool, args: [...args], env });
      return { code: options.nested?.code ?? 0, tail: options.nested?.tail ?? "", timedOut: false, aborted: false };
    }
    // every command that is not held starts through the descriptor closer: python3 -I -S -c <closer> <keep> -- <program> <args>
    const closed = tool === CLOSER_PYTHON && args[0] === "-I" && args[1] === "-S" && args[2] === "-c" && args[3] === CLOSE_EXTRA_FDS && args[5] === "--";
    started.push({ tool: closed ? (args[6] as string) : tool, args: closed ? args.slice(7) : [...args], env, cwd, ...(closed ? { keep: Number(args[4]) } : {}), ...(feed === undefined ? {} : { feed }) });
    for (const [stream, chunk] of options.chunks ?? []) onData?.(stream, chunk);
    return { code: options.code === undefined ? 0 : options.code, tail: "", timedOut: false, aborted: false };
  };
  const deps: HostGuestDeps = {
    start,
    host: withRootTrust(createSandboxHost(async () => ({ code: null, stdout: "", stderr: "", timedOut: false }))),
    platform: options.platform ?? "linux",
    home,
    stateDir,
    binaryDir: path.join(base, "engine-bin"),
    jobsRoot,
    cacheDir: base,
    searchPath: binDir,
    trust: acceptAllTrust(),
    selfCommand: options.selfCommand ?? ["/opt/fictional runner/fx runner", "it's.mjs"],
    uid: process.getuid?.(),
    closer: { ok: true, python3: CLOSER_PYTHON },
  };
  return { deps, started, probes, base, home, stateDir, jobsRoot, egressRoot: path.join(base, "setup-egress") };
}

function guestOf(w: ReturnType<typeof world>) {
  mkdirSync(w.jobsRoot, { recursive: true, mode: 0o700 });
  const root = path.join(w.jobsRoot, "g-test");
  mkdirSync(root, { mode: 0o700 });
  return { ...createHostGuest(w.deps, "su-1", root), root };
}

async function drain(command: Awaited<ReturnType<ReturnType<typeof guestOf>["guest"]["runCommand"]>>): Promise<{ out: string; exit: number }> {
  let out = "";
  for await (const chunk of command.logs()) out += `${chunk.stream}:${String(chunk.data)}`;
  return { out, exit: (await command.wait()).exitCode };
}

describe("D#587 B-9d: WSL2 networking mode", () => {
  const machine = (nat: boolean): NonNullable<HostGuestDeps["wsl"]> => ({ interopEntry: () => false, mountinfo: () => "26 1 8:16 / / rw,relatime - ext4 /dev/sdb rw\n", clearance: { denyPaths: ["/mnt"], nat } });

  it("a machine job on a clearance that was not granted for NAT (the microVM exemption, then a switch to os_sandbox) starts nothing, as an ordinary job does; a NAT clearance runs it", async () => {
    const refused = world();
    refused.deps.wsl = machine(false);
    await expect(guestOf(refused).guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: "wsl_mirrored_networking" });
    expect(refused.started).toEqual([]);
    const allowed = world();
    allowed.deps.wsl = machine(true);
    await guestOf(allowed).guest.runCommand({ cmd: "true", detached: true });
    expect(allowed.started).toHaveLength(1);
  });
});

describe("D#587 the standard tier's two levels start the runner's own bubblewrap copy", () => {
  const DENIED = readFileSync(path.join(__dirname, "..", "fixtures", "bwrap-0.11.1-nested-denied.stderr.txt"), "utf8");
  const SYSTEM_TEXT = "ELF-bwrap-1";
  /** A host whose file system also answers the copy's questions from a modelled root file system: the real directory of a test stays real for everything else. */
  const withCopyWorld = (w: ReturnType<typeof world>, tweak: (copy: World) => void = () => undefined, install = true): World => {
    const copy = new World(path.join(w.base, "bin", "bwrap"), SYSTEM_TEXT);
    if (install) {
      copy.placeCopy();
      copy.nodes.set(RECORD_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o644, text: JSON.stringify({ createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha(SYSTEM_TEXT) }) });
    }
    tweak(copy);
    const real = w.deps.host;
    w.deps.host = { ...real, copyIo: copy.io, readText: (target) => (copy.nodes.has(target) ? copy.readText(target) : undefined), isFile: (target) => target === UBUNTU_PROFILE_PATH || real.isFile(target) };
    return copy;
  };
  /** Every program a run named: the tool of each start and each probe, and every word of its arguments. */
  const named = (w: ReturnType<typeof world>): string[] => [...w.started, ...w.probes].flatMap((run) => [run.tool, ...run.args]);
  const stockOf = (w: ReturnType<typeof world>): string => path.join(w.base, "bin", "bwrap");

  it("with the copy installed and believed, the outer level, the inner level and the nested test all start the copy, and the system program is never named", async () => {
    const w = world();
    withCopyWorld(w);
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "echo", args: ["a"], detached: true });
    const run = w.started[0] as Started;
    expect(run.tool).toBe(COPY_PATH);
    // the filtered wrapper is given the inner level's program as its argument: the same copy
    expect(run.args).toContain(COPY_PATH);
    expect(run.args[run.args.indexOf("fx-egress") + 2]).toBe(COPY_PATH);
    const probe = w.probes[0] as (typeof w.probes)[number];
    expect(probe.tool).toBe(COPY_PATH);
    expect(probe.args.slice(probe.args.indexOf("--") + 1)).toEqual([COPY_PATH, ...NESTED_INNER_ARGS, "--", "true"]);
    expect(named(w)).not.toContain(stockOf(w));
  });

  it("with no copy, both levels and the nested test start the system program, as before", async () => {
    const w = world();
    withCopyWorld(w, () => undefined, false);
    await guestOf(w).guest.runCommand({ cmd: "echo", args: ["a"], detached: true });
    const run = w.started[0] as Started;
    expect(run.tool).toBe(stockOf(w));
    expect(run.args[run.args.indexOf("fx-egress") + 2]).toBe(stockOf(w));
    expect((w.probes[0] as (typeof w.probes)[number]).tool).toBe(stockOf(w));
    expect(named(w)).not.toContain(COPY_PATH);
  });

  /** A copy that is there but must not be believed, and what makes each so. */
  const BAD: Array<[string, (copy: World) => void]> = [
    ["owned by a user", (c) => c.nodes.set(COPY_PATH, { kind: "file", uid: 1000, gid: 1000, mode: 0o755, text: SYSTEM_TEXT })],
    ["owned by root but group-writable", (c) => c.nodes.set(COPY_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o775, text: SYSTEM_TEXT })],
    ["set-user-id", (c) => c.nodes.set(COPY_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o4755, text: SYSTEM_TEXT })],
    ["with changed content", (c) => c.nodes.set(COPY_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o755, text: "ELF-tampered" })],
    ["a link", (c) => c.nodes.set(COPY_PATH, { kind: "symlink", uid: 0, gid: 0, mode: 0o777 })],
    ["in a directory a user can write", (c) => c.nodes.set(COPY_DIR, { kind: "dir", uid: 1000, gid: 1000, mode: 0o755 })],
    ["with an install record a user wrote", (c) => c.nodes.set(RECORD_PATH, { kind: "file", uid: 1000, gid: 1000, mode: 0o644, text: c.nodes.get(RECORD_PATH)!.text! })],
    ["with an install record for other content", (c) => c.nodes.set(RECORD_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o644, text: JSON.stringify({ createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha("other") }) })],
    ["left over after the system bubblewrap changed", (c) => c.upgradeSource("ELF-bwrap-2")],
  ];
  for (const [what, tweak] of BAD) {
    it(`a copy ${what} is never started: both levels use the system program, and on a host that refuses the nested level the run is refused, not run`, async () => {
      const ok = world();
      withCopyWorld(ok, tweak);
      await guestOf(ok).guest.runCommand({ cmd: "true", detached: true });
      expect(named(ok)).not.toContain(COPY_PATH);
      expect((ok.started[0] as Started).tool).toBe(stockOf(ok));
      const blocked = world({ nested: { code: 1, tail: DENIED } });
      withCopyWorld(blocked, tweak);
      await expect(guestOf(blocked).guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: APPARMOR_BWRAP_PROFILE });
      expect(blocked.started).toEqual([]);
      expect(named(blocked)).not.toContain(COPY_PATH);
    });
  }

  it("a copy that is believed but whose profile is not loaded is still the program asked, and its refusal is the honest one (the stock program is not tried instead)", async () => {
    const w = world({ nested: { code: 1, tail: DENIED } });
    withCopyWorld(w);
    await expect(guestOf(w).guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: APPARMOR_BWRAP_PROFILE });
    expect(w.started).toEqual([]);
    expect(w.probes.map((p) => p.tool)).toEqual([COPY_PATH]);
    expect(named(w)).not.toContain(stockOf(w));
  });

  it("the nested test is asked again when the program changes between commands (a copy installed or taken out while the runner runs)", async () => {
    const w = world();
    const copy = withCopyWorld(w, () => undefined, false);
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "true", detached: true });
    await g.guest.runCommand({ cmd: "true", detached: true });
    expect(w.probes.map((p) => p.tool)).toEqual([stockOf(w)]);
    copy.placeCopy();
    copy.nodes.set(RECORD_PATH, { kind: "file", uid: 0, gid: 0, mode: 0o644, text: JSON.stringify({ createdParent: true, createdDir: true, createdCopy: true, createdProfile: true, copySha256: sha(SYSTEM_TEXT) }) });
    await g.guest.runCommand({ cmd: "true", detached: true });
    expect(w.probes.map((p) => p.tool)).toEqual([stockOf(w), COPY_PATH]);
    expect((w.started[2] as Started).tool).toBe(COPY_PATH);
  });
});

describe("D#587 the nested sandbox level, asked once before a command starts", () => {
  /** What bubblewrap 0.11.1 said for the inner level on Ubuntu 26.04 with the stock profile loaded, as captured. */
  const DENIED = readFileSync(path.join(__dirname, "..", "fixtures", "bwrap-0.11.1-nested-denied.stderr.txt"), "utf8");
  const withProfileFile = (w: ReturnType<typeof world>): void => {
    const real = w.deps.host;
    w.deps.host = { ...real, isFile: (target) => target === UBUNTU_PROFILE_PATH || real.isFile(target), readText: () => undefined };
  };

  it("runs the outer bubblewrap with the inner one inside, with the tier's flags and a clean environment, once for the guest", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "true", detached: true });
    await g.guest.runCommand({ cmd: "true", detached: true });
    expect(w.probes).toHaveLength(1);
    const probe = w.probes[0]!;
    expect(path.basename(probe.tool)).toBe("bwrap");
    expect(probe.args.slice(probe.args.indexOf("--") + 1).slice(1)).toEqual([...NESTED_INNER_ARGS, "--", "true"]);
    expect(Object.keys(probe.env).sort()).toEqual(["LC_ALL", "PATH"]);
    expect(w.started).toHaveLength(2);
  });

  it("refuses the command up front as apparmor_bwrap_profile, with the sentence, when the inner level is refused a namespace and Ubuntu's profile file is there; nothing is started", async () => {
    const w = world({ nested: { code: 1, tail: DENIED } });
    withProfileFile(w);
    const g = guestOf(w);
    const refused = await g.guest.runCommand({ cmd: "true", detached: true }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(HostGuestRefused);
    expect(refused).toMatchObject({ code: APPARMOR_BWRAP_PROFILE, message: `${APPARMOR_BWRAP_PROFILE}: ${APPARMOR_BWRAP_SENTENCE}` });
    expect(w.started).toEqual([]);
    // a block is not remembered as a pass: the next command asks again
    await expect(g.guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: APPARMOR_BWRAP_PROFILE });
    expect(w.probes).toHaveLength(2);
  });

  it("does not refuse for another failure of the inner level, or when Ubuntu's profile is not on the machine: the command starts as it always did", async () => {
    const other = world({ nested: { code: 1, tail: "bwrap: Can't mount proc on /newroot/proc: Operation not permitted\n" } });
    withProfileFile(other);
    await guestOf(other).guest.runCommand({ cmd: "true", detached: true });
    expect(other.started).toHaveLength(1);
    const noFile = world({ nested: { code: 1, tail: DENIED } });
    // a machine that has the profile file (the hosted Ubuntu runner) is made one that has not
    const realHost = noFile.deps.host;
    noFile.deps.host = { ...realHost, isFile: (target) => target !== UBUNTU_PROFILE_PATH && realHost.isFile(target), readText: () => undefined };
    await guestOf(noFile).guest.runCommand({ cmd: "true", detached: true });
    expect(noFile.started).toHaveLength(1);
  });
});

describe("what a command is started with", () => {
  it("runs under bubblewrap with the settings' rules: no write outside the job root, the home, state and agent directories hidden, the shared temp directories hidden, no network", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "echo", args: ["a b"], detached: true });
    const run = w.started[0] as Started;
    expect(path.basename(run.tool)).toBe("bwrap");
    const args = run.args;
    expect(args).toEqual(expect.arrayContaining(["--unshare-net", "--unshare-pid", "--unshare-user", "--die-with-parent", "--new-session"]));
    const binds = (flag: string): string[] => args.flatMap((arg, i) => (arg === flag ? [args[i + 1] as string] : []));
    // the only writable places are the root and its own temp directory
    expect(binds("--bind-try").sort()).toEqual([g.root, path.join(g.root, "tmp")].sort());
    for (const hidden of [w.home, w.stateDir, w.jobsRoot, path.join(w.base, "engine-bin"), "/tmp", "/var/tmp", "/dev/shm"]) {
      if (existsSync(hidden)) expect(binds("--tmpfs").some((dir) => hidden === dir || hidden.startsWith(`${dir}/`)), hidden).toBe(true);
    }
    // the command is the wrapper, then the host's words as separate arguments
    const tail = args.slice(args.indexOf("--") + 1);
    expect(tail.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(tail.slice(3, 4)).toEqual(["fx-egress"]);
    // the socket is NOT below the root the command can write: it is in the runner's own egress directory, which the sandbox is given read-only
    expect(tail.slice(4)).toEqual([path.join(w.egressRoot, "g-test", "v.sock_5253"), run.tool, "echo", "a b"]);
    expect(path.join(w.egressRoot, "g-test", "v.sock_5253").startsWith(`${g.root}${path.sep}`)).toBe(false);
    expect(binds("--bind-try").some((dir) => w.egressRoot.startsWith(dir) || dir.startsWith(w.egressRoot))).toBe(false);
    expect(binds("--ro-bind-try")).toContain(path.join(w.egressRoot, "g-test"));
    expect(binds("--tmpfs").some((dir) => w.egressRoot === dir || w.egressRoot.startsWith(`${dir}/`))).toBe(true);
    expect(run.cwd).toBe(g.root);
  });

  it("puts the runner's own program words in the wrapper single-quoted, so a space or a quote in a path is one word", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "true", detached: true });
    const script = (w.started[0] as Started).args[(w.started[0] as Started).args.indexOf("--") + 3] as string;
    expect(script).toContain(`'/opt/fictional runner/fx runner' 'it'\\''s.mjs' __egress-serve "$SOCK"`);
    // the forwarder is started before, and without, the filter's fd; the command is the second bubblewrap that loads it
    expect(script).toContain('__egress-serve "$SOCK" >/dev/null 2>&1 3<&- &');
    // readiness is the loopback port answering, never a file (a file the forwarder can write is a file the command can write)
    expect(script).toContain(`'/opt/fictional runner/fx runner' 'it'\\''s.mjs' __egress-wait`);
    expect(script).not.toMatch(/READY|ready/);
    // the command is in a process-id namespace of its own with its own /proc: the forwarder is not in it
    expect(script).toContain('"$BW" --seccomp 3 --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- "$@"; RC=$?');
    expect(script.indexOf("__egress-serve")).toBeLessThan(script.indexOf("--seccomp"));
  });

  it("feeds the Unix-socket filter to the command and hides the user's runtime directory (the session bus), as the check's sandbox does", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "true", detached: true });
    const run = w.started[0] as Started;
    expect(run.feed?.equals(unixSocketFilter() as Buffer)).toBe(true);
    if (existsSync(USER_RUNTIME_ROOT)) {
      const tmpfs = run.args.flatMap((arg, i) => (arg === "--tmpfs" ? [run.args[i + 1]] : []));
      expect(tmpfs).toContain(USER_RUNTIME_ROOT);
      // the hiding is part of the outer sandbox's own rules, before the command
      expect(run.args.lastIndexOf(USER_RUNTIME_ROOT)).toBeLessThan(run.args.indexOf("--"));
    }
  });

  it("starts nothing when this machine has no filter program (fail closed)", async () => {
    const w = world();
    const g = guestOf(w);
    // the filter is built for os.arch(); an architecture it does not know gives none
    const spy = vi.spyOn(os, "arch").mockReturnValue("riscv64");
    try {
      await expect(g.guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: "sandbox_unavailable" });
    } finally {
      spy.mockRestore();
    }
    expect(w.started).toEqual([]);
  });

  it("gives the command the host's PATH and a HOME and TMPDIR inside the root, the microVM table's pinned names, and no USER or LOGNAME", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.runCommand({ cmd: "true", env: guestEnvOf({}), detached: true });
    const env = (w.started[0] as Started).env;
    expect(env["PATH"]).toBe(w.deps.searchPath);
    expect(env["HOME"]).toBe(path.join(g.root, "tmp"));
    expect(env["TMPDIR"]).toBe(path.join(g.root, "tmp"));
    expect(env["HTTPS_PROXY"]).toBe("http://127.0.0.1:5253");
    expect(env).not.toHaveProperty("USER");
    expect(env).not.toHaveProperty("LOGNAME");
    // the pinned git rewrite names are the only ones with "KEY" in them
    expect(Object.keys(env).filter((name) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name) && !/^GIT_CONFIG_KEY_\d$/.test(name))).toEqual([]);
  });

  it("refuses a name outside the microVM's table or a pinned name with another value, and a working directory outside the root", async () => {
    const w = world();
    const g = guestOf(w);
    await expect(g.guest.runCommand({ cmd: "true", env: { ANTHROPIC_API_KEY: "x" }, detached: true })).rejects.toMatchObject({ code: "env_refused" });
    await expect(g.guest.runCommand({ cmd: "true", env: { HTTPS_PROXY: "http://example.test:1" }, detached: true })).rejects.toMatchObject({ code: "env_refused" });
    await expect(g.guest.runCommand({ cmd: "true", cwd: w.home, detached: true })).rejects.toMatchObject({ code: "path_refused" });
    expect(w.started).toEqual([]);
  });

  it("starts nothing when the sandbox tool is missing", async () => {
    const w = world();
    rmSync(path.join(w.deps.searchPath, "bwrap"));
    const g = guestOf(w);
    await expect(g.guest.runCommand({ cmd: "true", detached: true })).rejects.toBeInstanceOf(HostGuestRefused);
    expect(w.started).toEqual([]);
  });

  it("on macOS the guest is refused before any directory is made or any process started: untrusted setup code never runs under the Seatbelt profile", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      const w = world({ platform });
      // a Seatbelt tool is present: it still must not be used
      w.deps.host = { ...w.deps.host, isFile: (target: string) => target.endsWith("/sandbox-exec") };
      mkdirSync(w.jobsRoot, { recursive: true, mode: 0o700 });
      const root = path.join(w.jobsRoot, "g-test");
      mkdirSync(root, { mode: 0o700 });
      expect(() => createHostGuest(w.deps, "su-1", root)).toThrowError(expect.objectContaining({ code: "platform_unsupported", message: expect.stringContaining("not available on this platform") }));
      expect(existsSync(path.join(root, "tmp"))).toBe(false);
      expect(existsSync(w.egressRoot)).toBe(false);
      const vm = createHostSetupVm(w.deps);
      const port = vm.lifecycle.port as Exclude<typeof vm.lifecycle.port, (...args: never[]) => unknown>;
      await expect(port.create("su-mac", "agent")).rejects.toMatchObject({ code: "platform_unsupported" });
      // the refused create made no egress folder and no job folder (only the root this test made itself is there)
      expect(existsSync(w.egressRoot)).toBe(false);
      expect(readdirSync(w.jobsRoot)).toEqual(["g-test"]);
      expect(w.started).toEqual([]);
    }
  });
});

describe("the output and the exit code", () => {
  it("hands each chunk to logs() with its stream, whole multi-byte characters across chunks, and ends on the exit code", async () => {
    const euro = Buffer.from("€", "utf8");
    const w = world({ code: 3, chunks: [["stdout", Buffer.from("a")], ["stdout", euro.subarray(0, 1)], ["stdout", euro.subarray(1)], ["stderr", Buffer.from("e")]] });
    const g = guestOf(w);
    const done = await drain(await g.guest.runCommand({ cmd: "true", detached: true }));
    expect(done).toEqual({ out: "stdout:astdout:€stderr:e", exit: 3 });
  });

  it("reads a command that was killed (no exit code) as 137", async () => {
    const w = world({ code: null });
    const g = guestOf(w);
    expect((await drain(await g.guest.runCommand({ cmd: "true", detached: true }))).exit).toBe(137);
  });
});

describe("files go in only below the root, and never through a link", () => {
  it("writes with the given mode, makes missing parents, and refuses a path outside, a relative one and a dot-dot", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.writeFiles([{ path: path.join(g.root, "stage", "a", "b.txt"), content: "x€", mode: 0o600 }]);
    expect(readFileSync(path.join(g.root, "stage", "a", "b.txt"), "utf8")).toBe("x€");
    expect(lstatSync(path.join(g.root, "stage", "a", "b.txt")).mode & 0o777).toBe(0o600);
    for (const bad of [path.join(w.home, "x"), "relative.txt", `${g.root}/../escape.txt`, g.root]) {
      await expect(g.guest.writeFiles([{ path: bad, content: "x" }]), bad).rejects.toMatchObject({ code: "path_refused" });
    }
    expect(existsSync(path.join(w.base, "escape.txt"))).toBe(false);
  });

  it("refuses a parent that is a link and a last name that is a link, and writes nothing through either", async () => {
    const w = world();
    const g = guestOf(w);
    const outside = path.join(w.base, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "target.txt"), "keep");
    symlinkSync(outside, path.join(g.root, "linked-dir"));
    symlinkSync(path.join(outside, "target.txt"), path.join(g.root, "linked-file"));
    await expect(g.guest.writeFiles([{ path: path.join(g.root, "linked-dir", "target.txt"), content: "pwn" }])).rejects.toMatchObject({ code: "path_refused" });
    await expect(g.guest.writeFiles([{ path: path.join(g.root, "linked-file"), content: "pwn" }])).rejects.toThrow();
    expect(readFileSync(path.join(outside, "target.txt"), "utf8")).toBe("keep");
  });

  it("refuses everything after close", async () => {
    const w = world();
    const g = guestOf(w);
    await g.guest.close();
    await expect(g.guest.writeFiles([{ path: path.join(g.root, "a"), content: "x" }])).rejects.toMatchObject({ code: "closed" });
    await expect(g.guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: "closed" });
  });
});

describe("the egress policy", () => {
  it("starts no proxy before a policy is given, refuses one it cannot read (the guest keeps no way out), and replaces the proxy when a new one is given", async () => {
    const w = world();
    const g = guestOf(w);
    const socket = path.join(w.egressRoot, "g-test", "v.sock_5253");
    expect(existsSync(socket)).toBe(false);
    await expect(g.guest.updateNetworkPolicy({ allow: ["*.example.test"] })).rejects.toThrow();
    expect(existsSync(socket)).toBe(false);
    await g.guest.updateNetworkPolicy({ allow: ["pypi.org"] });
    expect(lstatSync(socket).isSocket()).toBe(true);
    // the standard tier's socket is never chmod-ed by name: it keeps the mode bind gave it (0777 less the umask), which its owner can connect to
    expect(lstatSync(socket).mode & 0o777).toBe(0o777 & ~process.umask());
    expect(lstatSync(path.join(w.egressRoot, "g-test")).mode & 0o7777).toBe(0o1770);
    expect(existsSync(path.join(g.root, "egress"))).toBe(false);
    await g.guest.updateNetworkPolicy({ allow: ["registry.npmjs.org"] });
    expect(lstatSync(socket).isSocket()).toBe(true);
    await g.guest.close();
    expect(existsSync(socket)).toBe(false);
    // the directory goes with the guest
    expect(existsSync(path.join(w.egressRoot, "g-test"))).toBe(false);
  });
});

describe("a link swapped in for the socket's name after the bind", () => {
  /** `listen` as the real one, except that the socket file is replaced by a link to `victim` the moment the bind is done (what a guest sharing the directory would do). */
  function swapping(victim: string): http.Server {
    const server = http.createServer();
    const real = server.listen.bind(server) as (...args: unknown[]) => http.Server;
    (server as unknown as { listen: (...args: unknown[]) => http.Server }).listen = (socketPath: unknown, done: unknown) =>
      real(socketPath, () => {
        rmSync(socketPath as string, { force: true });
        symlinkSync(victim, socketPath as string);
        (done as () => void)();
      });
    return server;
  }

  for (const ownerOnly of [true, false]) {
    it(`${ownerOnly ? "the standard tier's" : "the default"} listener refuses, and the file the link points to keeps its mode`, async () => {
      const dir = mkdtempSync(path.join(socketTmpRoot(), "fxchm-"));
      roots.push(dir);
      const victim = path.join(dir, "victim.txt");
      writeFileSync(victim, "keep", { mode: 0o600 });
      const server = swapping(victim);
      await expect(listenOnSocket(server, path.join(dir, "s.sock"), process.getuid?.() ?? 0, ownerOnly)).rejects.toThrow(/not a socket of this user/);
      expect(lstatSync(victim).mode & 0o777).toBe(0o600);
      server.close();
    });
  }
});

describe("the job roots", () => {
  it("makes one root per sandbox name, with the guest paths known from the name alone, removes it with the guest, and sweeps a root a crash left", async () => {
    const w = world();
    mkdirSync(w.jobsRoot, { mode: 0o700 });
    mkdirSync(path.join(w.jobsRoot, "g-left-by-a-crash", "locked"), { recursive: true });
    mkdirSync(w.egressRoot, { mode: 0o700 });
    mkdirSync(path.join(w.egressRoot, "g-left-by-a-crash"));
    chmodSync(path.join(w.jobsRoot, "g-left-by-a-crash", "locked"), 0o500);
    const vm = createHostSetupVm(w.deps);
    const paths = vm.pathsOf("su-job-1");
    const port = vm.lifecycle.port as Exclude<typeof vm.lifecycle.port, (...args: never[]) => unknown>;
    await port.create("su-job-1", "agent");
    expect(existsSync(path.join(w.jobsRoot, "g-left-by-a-crash"))).toBe(false);
    expect(existsSync(path.join(w.egressRoot, "g-left-by-a-crash"))).toBe(false);
    expect(path.dirname(paths.workspace)).toBe(path.dirname(paths.stage));
    expect(path.dirname(path.dirname(paths.stage))).toBe(w.jobsRoot);
    const guest = await vm.guestOf({ runId: "", sandboxName: "su-job-1", sessionId: "" });
    await guest.writeFiles([{ path: path.join(paths.stage, "f"), content: "x" }]);
    expect(existsSync(path.join(paths.stage, "f"))).toBe(true);
    await port.delete("su-job-1");
    expect(existsSync(path.dirname(paths.stage))).toBe(false);
    await expect(vm.guestOf({ runId: "", sandboxName: "su-job-1", sessionId: "" })).rejects.toBeInstanceOf(HostGuestRefused);
  });

  it("waits for the command's process group to end before the root is walked", async () => {
    const w = world();
    let ended = false;
    let release: (() => void) | undefined;
    w.deps.start = async (_tool, args, _env, _cwd, _limit, _tail, signal) => {
      // the nested-layer test (D#587) is not the command: it answers at once
      if (args.join("\0").includes(NESTED_INNER_ARGS.join("\0"))) return { code: 0, tail: "", timedOut: false, aborted: false };
      await new Promise<void>((resolve) => {
        release = resolve;
        signal?.addEventListener("abort", () => setTimeout(resolve, 300), { once: true });
      });
      ended = true;
      return { code: null, tail: "", timedOut: false, aborted: true };
    };
    const vm = createHostSetupVm(w.deps);
    const port = vm.lifecycle.port as Exclude<typeof vm.lifecycle.port, (...args: never[]) => unknown>;
    await port.create("su-wait", "agent");
    const guest = await vm.guestOf({ runId: "", sandboxName: "su-wait", sessionId: "" });
    await guest.runCommand({ cmd: "sleep", args: ["1000"], detached: true });
    const root = path.dirname(vm.pathsOf("su-wait").stage);
    await port.delete("su-wait");
    // `delete` returned only after the command's process group ended, and only then was the root removed
    expect(ended).toBe(true);
    expect(existsSync(root)).toBe(false);
    release?.();
  });

  it("never walks or changes anything through a link left in the root", async () => {
    const w = world();
    const outside = path.join(w.base, "outside");
    mkdirSync(path.join(outside, "inner"), { recursive: true });
    chmodSync(path.join(outside, "inner"), 0o500);
    writeFileSync(path.join(outside, "keep.txt"), "keep");
    const vm = createHostSetupVm(w.deps);
    const port = vm.lifecycle.port as Exclude<typeof vm.lifecycle.port, (...args: never[]) => unknown>;
    await port.create("su-link", "agent");
    const root = path.dirname(vm.pathsOf("su-link").stage);
    symlinkSync(outside, path.join(root, "dir-link"));
    symlinkSync(path.join(outside, "keep.txt"), path.join(root, "file-link"));
    mkdirSync(path.join(root, "locked"));
    chmodSync(path.join(root, "locked"), 0o500);
    await port.delete("su-link");
    expect(existsSync(root)).toBe(false);
    // the target of the link is untouched: still there, its mode not widened, its contents not removed
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(lstatSync(path.join(outside, "inner")).mode & 0o777).toBe(0o500);
    chmodSync(path.join(outside, "inner"), 0o700);
  });

  it("refuses a jobs root that is not a private directory of this user", async () => {
    const w = world();
    mkdirSync(w.jobsRoot, { mode: 0o755 });
    chmodSync(w.jobsRoot, 0o755);
    const vm = createHostSetupVm(w.deps);
    const port = vm.lifecycle.port as Exclude<typeof vm.lifecycle.port, (...args: never[]) => unknown>;
    await expect(port.create("su-job-2", "agent")).rejects.toMatchObject({ code: "root_unusable" });
  });

  it("admits one guest at a time", async () => {
    const w = world();
    const vm = createHostSetupVm(w.deps);
    expect(vm.lifecycle.caps?.maxVms).toBe(1);
  });
});

describe("choosing the guest by the engine", () => {
  const context = (reports: unknown[]) => ({ job: {} as never, signal: new AbortController().signal, reporter: { closed: false, report: async (step: unknown) => (reports.push(step), "recorded" as const) } });

  it("runs the microVM handler on microvm and the standard one on os_sandbox, asking the engine for each job", async () => {
    const ran: string[] = [];
    let engine: "microvm" | "os_sandbox" = "os_sandbox";
    const handler = setupHandlerFor({ microvm: async () => void ran.push("microvm"), standard: async () => void ran.push("standard") }, () => engine);
    await handler?.(context([]));
    engine = "microvm";
    await handler?.(context([]));
    expect(ran).toEqual(["standard", "microvm"]);
  });

  it("reports engine_unsupported (and starts nothing) when the engine's guest is not in this build, and has no handler at all when there are neither", async () => {
    const reports: unknown[] = [];
    await setupHandlerFor({ microvm: async () => undefined, standard: undefined }, () => "os_sandbox")?.(context(reports));
    expect(reports).toEqual([{ sub_step: "engine_fetch", state: "failed", failure_code: "engine_unsupported", failure_reason: "no_guest" }]);
    expect(setupHandlerFor({ microvm: undefined, standard: undefined }, () => "os_sandbox")).toBeUndefined();
  });
});

describe("the __egress-serve command", () => {
  it("is a hidden command that wants one absolute socket, and starts nothing without it", async () => {
    const out: string[] = [];
    for (const argv of [["__egress-serve"], ["__egress-serve", "relative.sock"]]) {
      expect(await runCli({ argv, home: "/home/fictional", stdout: (t) => void out.push(t), stderr: (t) => void out.push(t) }), argv.join(" ")).toBe(2);
    }
    expect(out.join("")).toContain("an absolute socket");
    const help: string[] = [];
    expect(await runCli({ argv: ["--help"], home: "/home/fictional", stdout: (t) => void help.push(t), stderr: () => undefined })).toBe(0);
    expect(help.join("")).not.toContain("__egress-serve");
    expect(help.join("")).not.toContain("__egress-wait");
  });
});

describe("D#587 the descriptor closer in front of a guest command that is not held", () => {
  it("starts through the closer, which keeps 0 to 3 exactly when the seccomp filter is fed on 3", async () => {
    const w = world();
    await guestOf(w).guest.runCommand({ cmd: "echo", args: ["a"], detached: true });
    expect(w.started).toHaveLength(1);
    const run = w.started[0] as Started;
    expect(path.basename(run.tool)).toBe("bwrap");
    expect(run.keep).toBe(3);
    expect(run.feed?.length ?? 0).toBeGreaterThan(0);
  });

  it("a machine with no closer, or one that was refused, starts nothing: the one code, and no process", async () => {
    const none = world();
    delete none.deps.closer;
    await expect(guestOf(none).guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: "sandbox_unavailable" });
    expect(none.started).toEqual([]);
    const refused = world();
    refused.deps.closer = { ok: false, reason: "python3 was not found" };
    await expect(guestOf(refused).guest.runCommand({ cmd: "true", detached: true })).rejects.toBeInstanceOf(HostGuestRefused);
    expect(refused.started).toEqual([]);
  });

  // The guest lives as long as the runner and the closer follows the machine's python3 (`createLiveJobLimits`): a function is asked for every command.
  it("a closer given as a function is read for every command: bad at first, then fixed, the next command starts through the new python3; then bad again and the next refuses", async () => {
    const w = world();
    let now: HostGuestDeps["closer"] = { ok: false, reason: "python3 was not found" };
    w.deps.closer = () => (typeof now === "function" ? now() : now);
    const g = guestOf(w);
    await expect(g.guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: "sandbox_unavailable" });
    expect(w.started).toEqual([]);
    now = { ok: true, python3: "/new/fictional/python3" };
    await g.guest.runCommand({ cmd: "true", detached: true });
    expect(w.started).toHaveLength(1);
    expect((w.started[0] as Started).tool).toBe("/new/fictional/python3");
    expect((w.started[0] as Started).args.slice(0, 3)).toEqual(["-I", "-S", "-c"]);
    now = { ok: false, reason: "python3 is not owned by root" };
    await expect(g.guest.runCommand({ cmd: "true", detached: true })).rejects.toMatchObject({ code: "sandbox_unavailable" });
    expect(w.started).toHaveLength(1);
  });

  it("a held supervisor's PATH keeps no untrusted directory (CWE-426): the planted writable directory is dropped, the trusted ones stay in order; a plain command gets the same filter", async () => {
    const w = world();
    const tools = { systemdRun: "/new/fictional/systemd-run", systemctl: "/new/fictional/systemctl", env: "/new/fictional/env", python3: "/new/fictional/python3" };
    w.deps.scope = { tools, runtimeDir: "/run/user/1000", budget: { memoryBytes: 1 << 30, tasks: 64 } };
    const good = closedDir(path.join(w.base, "good-bin"));
    const planted = closedDir(path.join(w.base, "planted-bin"));
    chmodSync(planted, 0o775);
    const later = closedDir(path.join(w.base, "later-bin"));
    const bin = w.deps.searchPath;
    w.deps.searchPath = [bin, good, planted, later].join(":");
    w.deps.trust = scratchTrust(w.base);
    const g = guestOf(w);
    await g.guest.hold({ cmd: "true", args: [], unit: "fx-engine-session-1", limitMs: 1000, mode: "supervisor" });
    expect(w.started).toHaveLength(1);
    expect((w.started[0] as Started).env.PATH!.split(":")).toEqual([bin, good, later]);
    // a command that is not held gets the same filter (CWE-426): the planted directory is dropped, the trusted ones stay in order
    await g.guest.runCommand({ cmd: "true", detached: true });
    expect((w.started[1] as Started).env.PATH!.split(":")).toEqual([bin, good, later]);
  });

  it("a held command's scope given as a function is read for every command: none refuses, and the tools it later names are the ones the start uses", async () => {
    const w = world();
    const tools = { systemdRun: "/new/fictional/systemd-run", systemctl: "/new/fictional/systemctl", env: "/new/fictional/env", python3: "/new/fictional/python3" };
    let scope: ReturnType<NonNullable<Extract<HostGuestDeps["scope"], () => unknown>>> = undefined;
    w.deps.scope = () => scope;
    const g = guestOf(w);
    await expect(g.guest.hold({ cmd: "true", args: [], unit: "fx-engine-session-1", limitMs: 1000 })).rejects.toMatchObject({ code: "sandbox_unavailable" });
    expect(w.started).toEqual([]);
    scope = { tools, runtimeDir: "/run/user/1000", budget: { memoryBytes: 1 << 30, tasks: 64 } };
    await g.guest.hold({ cmd: "true", args: [], unit: "fx-engine-session-1", limitMs: 1000 });
    expect(w.started).toHaveLength(1);
    // the closer first, then systemd-run behind it (D#587)
    expect((w.started[0] as Started).tool).toBe(tools.python3);
    expect((w.started[0] as Started).args).toContain(tools.systemdRun);
    expect((w.started[0] as Started).env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
  });
});

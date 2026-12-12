import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitCapture } from "../../src/daemon/git.js";
import { SELF_PROBE_SCRIPT, findNode22, probeServiceLimits, resolveNode22, selfProbeService, type SelfProbeDeps, type ServiceProbeDeps } from "../../src/sandbox/serviceProbe.js";
import { realPathOrUndefined } from "../../src/sandbox/probeHost.js";
import { everyoneClosedTrust, plantTool, scratchTrust } from "../helpers/userTrust.js";
import { PACKAGE_DIR } from "../helpers/srcFiles.js";
import { expectedCgroupLimits } from "../../src/sandbox/serviceSandbox.js";
import { serviceFilter } from "../../src/sandbox/serviceSeccomp.js";

/** FA-12.1 with a fake user manager: the probe refuses unless the kernel says the limits are in force. The real scope is in service.bwrap.test.ts. */
/** A stand-in program: python3 must look like an ELF binary (the probe refuses a script); the others may be scripts. */
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
const fakeTool = (name: string): Buffer | string => (name === "python3" ? ELF : "#!/bin/sh\n");
let bin: string;
beforeAll(() => {
  bin = mkdtempSync(path.join(os.tmpdir(), "fxprobe-"));
  for (const name of ["systemd-run", "systemctl", "env", "prlimit", "python3", "bwrap", "node", "node24"]) {
    writeFileSync(path.join(bin, name), fakeTool(name));
    chmodSync(path.join(bin, name), 0o755);
  }
  mkdirSync(path.join(bin, "v24"));
  writeFileSync(path.join(bin, "v24", "node"), "#!/bin/sh\n");
  chmodSync(path.join(bin, "v24", "node"), 0o755);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

interface Fake {
  controllers?: string;
  readBack?: Partial<Record<"memory.max" | "memory.swap.max" | "pids.max" | "cpu.max", string>>;
  nodeVersion?: string;
  scopeCode?: number;
}
function deps(fake: Fake = {}, over: Partial<ServiceProbeDeps> = {}): ServiceProbeDeps {
  const capture: GitCapture = async (command, args) => {
    const name = path.basename(command);
    if (name === "node") return { code: 0, stdout: `${fake.nodeVersion ?? "v22.4.0"}\n`, timedOut: false };
    if (name === "bwrap") return { code: 0, stdout: "usage: bwrap [OPTION...] COMMAND\n --disable-userns  Disable\n", timedOut: false };
    // systemd-run: the plain scope of detectScopeSupport ends in `true`; the read-back scope runs `node -e`
    if (!args.includes("-e")) return { code: fake.scopeCode ?? 0, stdout: "", timedOut: false };
    const pass = (flag: string): string => args.find((a) => a.startsWith(`${flag}=`))?.split("=")[1] ?? "";
    const want = expectedCgroupLimits({ memory_mb: Number.parseInt(pass("MemoryMax"), 10), tasks: Number(pass("TasksMax")), cpu_percent: Number.parseInt(pass("CPUQuota"), 10) });
    // the properties come as `-p`, value pairs
    const props = args.flatMap((a, i) => (args[i - 1] === "-p" ? [a] : []));
    const mem = Number.parseInt((props.find((p) => p.startsWith("MemoryMax=")) ?? "").split("=")[1] ?? "", 10);
    const enforced = { ...want, "memory.max": String(mem * 1024 * 1024), ...fake.readBack };
    return { code: 0, stdout: JSON.stringify(enforced), timedOut: false };
  };
  return {
    runtimeView: { isDir: () => false, readLink: () => undefined }, protectedPaths: [],
    platform: "linux", uid: 1000, runtimeDir: "/run/user/1000", searchPath: bin, fallbackDirs: [], capture, isDir: () => true, realPath: (f) => f, testOnlyRealPath: (f) => f, stat: () => ({ uid: 0, mode: 0o100755 }),
    readText: () => fake.controllers ?? "cpuset cpu io memory hugetlb pids rdma misc", ...over,
  };
}

describe("probeServiceLimits", () => {
  it("passes when every controller is delegated and the scope reads back what was asked", async () => {
    const probe = await probeServiceLimits(deps());
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.tools.prlimit).toBe(path.join(bin, "prlimit"));
      expect(probe.tools.node).toBe(path.join(bin, "node"));
      expect(probe.disableUserns).toBe(true);
    }
  });
  it.each([["cpu", "memory pids"], ["pids", "cpu memory"], ["memory", "cpu pids"]])("refuses when the %s controller is not delegated", async (name, controllers) => {
    const probe = await probeServiceLimits(deps({ controllers }));
    expect(probe).toMatchObject({ ok: false, code: "limits_not_enforced" });
    expect(!probe.ok && probe.reason).toContain(name === "cpu" ? "cpu" : name);
  });
  it.each(["cpu.max", "memory.max", "memory.swap.max", "pids.max"] as const)("refuses when the scope reads back %s as something else", async (file) => {
    const probe = await probeServiceLimits(deps({ readBack: { [file]: file === "cpu.max" ? "max 100000" : "max" } }));
    expect(probe).toMatchObject({ ok: false, code: "limits_not_enforced" });
    expect(!probe.ok && probe.reason).toContain(file);
  });
  it("refuses a Node whose prefix holds the home directory or the state, and says why", async () => {
    const probe = await probeServiceLimits(deps({}, { protectedPaths: [path.join(path.dirname(bin), "state")] }));
    expect(probe).toMatchObject({ ok: false, code: "limits_not_enforced" });
    expect(!probe.ok && probe.reason).toContain("Node runtime cannot be used");
    expect((await probeServiceLimits(deps({}, { protectedPaths: [os.tmpdir() + "-elsewhere"] }))).ok).toBe(true);
  });
  it("refuses when the scope cannot start, or prlimit, bubblewrap or Node 22 is missing", async () => {
    expect((await probeServiceLimits(deps({ scopeCode: 1 }))).ok).toBe(false);
    const without = mkdtempSync(path.join(os.tmpdir(), "fxprobe-"));
    try {
      for (const name of ["systemd-run", "systemctl", "env", "python3", "bwrap", "node"]) {
        writeFileSync(path.join(without, name), fakeTool(name));
        chmodSync(path.join(without, name), 0o755);
      }
      const missing = await probeServiceLimits(deps({}, { searchPath: without }));
      expect(!missing.ok && missing.reason).toContain("prlimit");
    } finally {
      rmSync(without, { recursive: true, force: true });
    }
    // bwrap is judged by the trust rule (testOnlyRealPath), then kept as the resolver returned it, like prlimit: no second resolution that could fail separately.
    expect((await probeServiceLimits(deps({}, { realPath: (f) => (path.basename(f) === "bwrap" ? undefined : f) }))).ok).toBe(true);
    expect((await probeServiceLimits(deps({ nodeVersion: "v24.1.0" }))).ok).toBe(false);
    expect((await probeServiceLimits(deps({}, { platform: "darwin" }))).ok).toBe(false);
  });
});

describe("resolveNode22", () => {
  it("skips a node whose own version is not 22, and answers the first that is", async () => {
    const seen: string[] = [];
    const capture: GitCapture = async (command) => (seen.push(command), { code: 0, stdout: command.includes("v24") ? "v24.2.0\n" : "v22.9.1\n", timedOut: false });
    const found = await resolveNode22({ searchPath: path.join(bin, "v24"), nodeDirs: [bin], fallbackDirs: [], realPath: (f) => f, capture, trust: everyoneClosedTrust() });
    expect(found).toBe(path.join(bin, "node"));
    expect(seen[0]).toBe(path.join(bin, "v24", "node"));
    expect(await resolveNode22({ searchPath: path.join(bin, "v24"), fallbackDirs: [], realPath: (f) => f, capture, trust: everyoneClosedTrust() })).toBeUndefined();
  });

  describe("D#587 CWE-426: node is run only from a copy the login or root owns and nobody else can change", () => {
    const say22: GitCapture = async () => ({ code: 0, stdout: "v22.9.1\n", timedOut: false });
    const mine = (): string => mkdtempSync(path.join(os.tmpdir(), "fxnode-"));

    it("a group-writable earlier copy is skipped and its --version is never run; the trusted later copy is chosen", async () => {
      const scratch = mine();
      try {
        const bad = plantTool(path.join(scratch, "bad"), "node");
        chmodSync(bad, 0o775);
        const good = plantTool(path.join(scratch, "nvm", "bin"), "node");
        const ran: string[] = [];
        const capture: GitCapture = async (command, args, env, ms) => (ran.push(command), say22(command, args, env, ms));
        const found = await findNode22({ searchPath: [path.dirname(bad), path.dirname(good)].join(path.delimiter), fallbackDirs: [], realPath: realPathOrUndefined, capture, trust: scratchTrust(scratch) });
        expect(found).toEqual({ ok: true, node: realpathSync(good) });
        expect(ran).toEqual([realpathSync(good)]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    it("a copy another user owns is skipped the same way", async () => {
      const scratch = mine();
      try {
        const bad = plantTool(path.join(scratch, "other"), "node");
        const good = plantTool(path.join(scratch, "mine"), "node");
        const trust = scratchTrust(scratch, { [path.join(realpathSync(scratch), "other")]: 4242 });
        const found = await findNode22({ searchPath: [path.dirname(bad), path.dirname(good)].join(path.delimiter), fallbackDirs: [], realPath: realPathOrUndefined, capture: say22, trust });
        expect(found).toEqual({ ok: true, node: realpathSync(good) });
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    it("with no trusted copy nothing is run and one path-free sentence says why", async () => {
      const scratch = mine();
      try {
        const bad = plantTool(path.join(scratch, "bad"), "node");
        chmodSync(bad, 0o777);
        const ran: string[] = [];
        const capture: GitCapture = async (command, args, env, ms) => (ran.push(command), say22(command, args, env, ms));
        const found = await findNode22({ searchPath: path.dirname(bad), fallbackDirs: [], realPath: realPathOrUndefined, capture, trust: scratchTrust(scratch) });
        expect(found).toEqual({ ok: false, reason: "node can be changed by its group or by other users: remove group and other write permission from it and the directories above it (chmod g-w,o-w), or install it under your own account or system-wide" });
        expect(ran).toEqual([]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });

    it("probeServiceLimits judges node with the same facts as the other tools: another user's copy refuses with the sentence, a root-owned one passes", async () => {
      const refused = await probeServiceLimits(deps({}, { stat: (t) => (path.basename(t) === "node" || t.endsWith("/node") ? { uid: 4242, mode: 0o100755 } : { uid: 0, mode: 0o100755 }) }));
      expect(refused).toEqual({ ok: false, code: "limits_not_enforced", reason: "node is not owned by the login user or root: remove group and other write permission from it and the directories above it (chmod g-w,o-w), or install it under your own account or system-wide" });
      expect((await probeServiceLimits(deps())).ok).toBe(true);
    });

    it("no plain lookup of node remains in the probe", () => {
      const text = readFileSync(path.join(PACKAGE_DIR, "src", "sandbox", "serviceProbe.ts"), "utf8");
      expect(text).toContain("resolveUserOwnedToolAmong(\"node\"");
    });
  });
});

describe("selfProbeService", () => {
  const good = { marker: "fx-service-probe", inet: "EPERM", hidden: [], pids: 2, capEff: "0000000000000000", noNewPrivs: "1", seccomp: "2", dataWrite: true, appWrite: false };
  const base = async (said: Record<string, unknown>, ran: { code?: number } = {}) => {
    const calls: { args: string[]; feed: Buffer | undefined; staged: number; cleaned: number } = { args: [], feed: undefined, staged: 0, cleaned: 0 };
    const probe = await probeServiceLimits(deps());
    if (!probe.ok) throw new Error("setup");
    const input: SelfProbeDeps = {
      limits: probe, stateDir: "/state", random: () => "0a1b2c3d-1111-4222-8333-444455556666", arch: "x64",
      stage: async () => (calls.staged++, { cleanup: () => void calls.cleaned++ }),
      run: async (_command, args, _env, _cwd, _timeout, _tail, _signal, feed) => ((calls.args = [...args]), (calls.feed = feed), { code: ran.code ?? 0, tail: `noise\n${JSON.stringify(said)}\n`, timedOut: false, aborted: false }),
    };
    return { result: await selfProbeService(input), calls };
  };
  it("passes on a clean report, runs the production launch with the filter on its descriptor, and cleans up", async () => {
    const { result, calls } = await base(good);
    expect(result).toEqual({ ok: true });
    expect(calls.args.slice(calls.args.indexOf("--seccomp"), calls.args.indexOf("--seccomp") + 2)).toEqual(["--seccomp", "3"]);
    expect(calls.args.at(-1)).toBe("server-dist/probe.cjs");
    expect(calls.feed?.equals(serviceFilter("x64") as Buffer)).toBe(true);
    expect(calls).toMatchObject({ staged: 1, cleaned: 1 });
  });
  it.each([
    [{ marker: "x" }, "marker"], [{ inet: "ok" }, "network"], [{ hidden: ["/home"] }, "host path"], [{ pids: 9 }, "processes"], [{ capEff: "0000000000000001" }, "capabilities"],
    [{ noNewPrivs: "0" }, "no_new_privs"], [{ seccomp: "0" }, "seccomp"], [{ dataWrite: false }, "data directory"], [{ appWrite: true }, "bundle"],
  ])("refuses a report with %j", async (change, word) => {
    const { result, calls } = await base({ ...good, ...change });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(word);
    expect(calls.cleaned).toBe(1);
  });
  it("refuses a probe that did not run or printed nothing parseable", async () => {
    expect((await base(good, { code: 1 })).result.ok).toBe(false);
    const { result } = await base("not json" as unknown as Record<string, unknown>);
    expect(result.ok).toBe(false);
  });
  it("skips exactly the bound Node prefix under /opt or /srv, and still requires the rest of them to be hidden", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "fxhide-"));
    try {
      const make = (...dirs: string[]): void => dirs.forEach((d) => mkdirSync(path.join(root, d), { recursive: true }));
      make("opt/node-v22/bin", "srv/data", "etc/a/b", "ok/x/y");
      const leaks = (bound: string[], hidden: string[]): string[] => {
        const out = execFileSync(process.execPath, ["-e", SELF_PROBE_SCRIPT], { env: { PROBE_BOUND: JSON.stringify(bound.map((b) => path.join(root, b))), PROBE_HIDDEN: JSON.stringify(hidden.map((h) => path.join(root, h))) }, encoding: "utf8" });
        const facts = JSON.parse(out.trim().split("\n").pop() as string) as { hidden: string[] };
        return facts.hidden.filter((h) => h.startsWith(root)).map((h) => path.relative(root, h));
      };
      expect(leaks(["opt/node-v22"], ["opt", "srv"])).toEqual(["srv"]);
      make("opt/other");
      expect(leaks(["opt/node-v22"], ["opt", "srv"])).toEqual(["opt", "srv"]);
      expect(leaks(["etc/a/b"], ["etc"])).toEqual([]);
      expect(leaks([], ["opt", "gone"])).toEqual(["opt"]);    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("names /proc only through a join", () => {
    expect(SELF_PROBE_SCRIPT).not.toContain("/proc/");
  });
});

describe("probeServiceLimits: the links a scope tool is reached through (production-shaped deps: the kernel's own resolution, no test-only stand-ins)", () => {
  let root: string;
  let held: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "fxprobe-hops-"));
    held = path.join(root, "second-hop");
    mkdirSync(path.join(root, "real"));
    mkdirSync(path.join(root, "sw"));
    mkdirSync(held);
    for (const name of ["systemd-run", "systemctl", "env"]) writeFileSync(path.join(root, "real", name), fakeTool(name), { mode: 0o755 });
    // two hops: sw/<tool> -> second-hop/<tool> -> real/<tool>
    for (const name of ["systemd-run", "systemctl", "env"]) {
      symlinkSync(path.join(root, "real", name), path.join(held, name));
      symlinkSync(path.join(held, name), path.join(root, "sw", name));
    }
    for (const name of ["prlimit", "python3", "bwrap", "node"]) writeFileSync(path.join(root, "sw", name), fakeTool(name), { mode: 0o755 });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const probeDeps = (holderUid: number): ServiceProbeDeps => {
    // the kernel's own resolution on both fields, like `realServiceProbeDeps`: no test-only stand-in
    const base = deps({}, { searchPath: path.join(root, "sw"), realPath: realPathOrUndefined });
    delete base.testOnlyRealPath;
    return { ...base, stat: (t) => (t === held ? { uid: holderUid, mode: 0o040755 } : { uid: 0, mode: 0o100755 }) };
  };
  it("accepts the chain when every directory that holds a link is root's", async () => {
    expect((await probeServiceLimits(probeDeps(0))).ok).toBe(true);
  });
  it("refuses a second hop held in a login-owned directory", async () => {
    const probe = await probeServiceLimits(probeDeps(1000));
    expect(probe.ok).toBe(false);
    if (!probe.ok) expect(probe.reason).toContain("sits in a directory that is not owned by root");
  });
});

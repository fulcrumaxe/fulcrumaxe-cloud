/**
 * D#587 follow-up: `prlimit` and `bwrap` of the app-backend chain come only from places nobody but root can change (the rule the scope tools already follow).
 * Host facts are injected except in the link test, which uses the kernel's own resolution.
 */
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitCapture } from "../../src/daemon/git.js";
import { probeServiceLimits, type ServiceProbeDeps } from "../../src/sandbox/serviceProbe.js";
import { realPathOrUndefined } from "../../src/sandbox/probeHost.js";
import { expectedCgroupLimits, resolveTrustedToolAmong } from "../../src/sandbox/serviceSandbox.js";

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
const fakeTool = (name: string): Buffer | string => (name === "python3" ? ELF : "#!/bin/sh\n");
const ALL = ["systemd-run", "systemctl", "env", "prlimit", "python3", "bwrap", "node"];
type Facts = { uid: number; mode: number };
const ROOT_FILE: Facts = { uid: 0, mode: 0o100755 };

const made: string[] = [];
function toolDir(names: readonly string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxtrust-"));
  made.push(dir);
  for (const name of names) writeFileSync(path.join(dir, name), fakeTool(name), { mode: 0o755 });
  return dir;
}
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

let good: string;
let bad: string;
beforeAll(() => {
  good = toolDir(ALL);
  bad = toolDir(["prlimit", "bwrap"]);
});

const capture: GitCapture = async (command, args) => {
  const name = path.basename(command);
  if (name === "node") return { code: 0, stdout: "v22.4.0\n", timedOut: false };
  if (name === "bwrap") return { code: 0, stdout: " --disable-userns\n", timedOut: false };
  if (!args.includes("-e")) return { code: 0, stdout: "", timedOut: false };
  const props = args.flatMap((a, i) => (args[i - 1] === "-p" ? [a] : []));
  const val = (k: string): string => (props.find((p) => p.startsWith(`${k}=`)) ?? "").split("=")[1] ?? "";
  return { code: 0, stdout: JSON.stringify(expectedCgroupLimits({ memory_mb: Number.parseInt(val("MemoryMax"), 10), tasks: Number(val("TasksMax")), cpu_percent: Number.parseInt(val("CPUQuota"), 10) })), timedOut: false };
};

function deps(searchPath: string, stat: (t: string) => Facts | undefined): ServiceProbeDeps {
  return {
    runtimeView: { isDir: () => false, readLink: () => undefined }, protectedPaths: [], platform: "linux", uid: 1000, runtimeDir: "/run/user/1000", searchPath, fallbackDirs: [], capture,
    isDir: () => true, realPath: (f) => f, testOnlyRealPath: (f) => f, stat: (t) => stat(t) ?? ROOT_FILE, readText: () => "cpuset cpu io memory hugetlb pids rdma misc",
  };
}
const under = (dir: string, facts: Facts) => (t: string): Facts | undefined => (t === dir || t.startsWith(`${dir}/`) ? facts : undefined);

describe("probeServiceLimits trusts prlimit and bwrap only from root-controlled places", () => {
  it("a login-owned copy earlier on PATH is skipped and the trusted one later is chosen", async () => {
    const probe = await probeServiceLimits(deps([bad, good].join(path.delimiter), under(bad, { uid: 1000, mode: 0o100755 })));
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.tools.prlimit).toBe(path.join(good, "prlimit"));
      expect(probe.tools.bwrap).toBe(path.join(good, "bwrap"));
    }
  });

  it("a group-writable copy earlier on PATH is skipped the same way", async () => {
    const probe = await probeServiceLimits(deps([bad, good].join(path.delimiter), (t) => (t === path.join(bad, "bwrap") || t === path.join(bad, "prlimit") ? { uid: 0, mode: 0o100775 } : undefined)));
    expect(probe.ok && probe.tools.bwrap).toBe(path.join(good, "bwrap"));
    expect(probe.ok && probe.tools.prlimit).toBe(path.join(good, "prlimit"));
  });

  it("with no trusted copy it refuses with the tool's name and the check (not 'not found'), and names no path", async () => {
    const only = toolDir(ALL);
    const p = await probeServiceLimits(deps(only, (t) => (t === path.join(only, "prlimit") ? { uid: 1000, mode: 0o100755 } : undefined)));
    expect(p).toMatchObject({ ok: false, code: "limits_not_enforced" });
    expect(!p.ok && p.reason).toBe("prlimit is not owned by root: install the system package for it");
    const b = await probeServiceLimits(deps(only, (t) => (t === path.join(only, "bwrap") ? { uid: 1000, mode: 0o100755 } : undefined)));
    expect(!b.ok && b.reason).toBe("bwrap is not owned by root: install the system package for it");
    expect(!b.ok && b.reason).not.toContain(only);
  });

  it("bwrap and prlimit come back in the same form: a copy reached through the system profile's link stays that link for both (neither is resolved to its store path)", async () => {
    const store = ["", "nix", "store"].join("/");
    const storeOf = (t: string): string => `${store}/abc-${path.basename(t)}/bin/${path.basename(t)}`;
    const probe = await probeServiceLimits({
      ...deps(good, () => undefined),
      trustedStoreDirs: [good],
      testOnlyRealPath: (t) => (["bwrap", "prlimit"].includes(path.basename(t)) && path.dirname(t) === good ? storeOf(t) : t),
      realPath: (t) => (path.basename(t) === "bwrap" ? storeOf(t) : t),
    });
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.tools.bwrap).toBe(path.join(good, "bwrap"));
      expect(probe.tools.prlimit).toBe(path.join(good, "prlimit"));
    }
  });

  it("a link from a root-owned directory into a login-owned target is refused (kernel resolution, no test-only stand-ins)", async () => {
    const holder = toolDir(["systemd-run", "systemctl", "env", "python3", "node"]);
    for (const name of ["prlimit", "bwrap"]) symlinkSync(path.join(bad, name), path.join(holder, name));
    const realBad = realpathSync(bad);
    const base = deps(holder, (t) => (t === realBad || t.startsWith(`${realBad}/`) ? { uid: 1000, mode: 0o100755 } : undefined));
    delete base.testOnlyRealPath;
    const probe = await probeServiceLimits({ ...base, realPath: realPathOrUndefined });
    expect(probe.ok).toBe(false);
    expect(!probe.ok && probe.reason).toMatch(/^prlimit (is not owned by root|sits in a directory)/);
  });

  it("NixOS: a store program reached through the system profile is accepted; a user profile or a store directory on PATH is not", () => {
    const store = ["", "nix", "store"].join("/");
    for (const name of ["prlimit", "bwrap"]) {
      const real = `${store}/abc-${name}/bin/${name}`;
      const io = {
        realPath: (t: string) => (path.basename(t) === name ? real : t),
        head: () => ELF,
        stat: (t: string): Facts => (t === store ? { uid: 0, mode: 0o041775 } : t === real ? { uid: 0, mode: 0o100555 } : { uid: 0, mode: 0o040755 }),
      };
      const system = `${["", "run", "current-system", "sw", "bin"].join("/")}/${name}`;
      expect(resolveTrustedToolAmong(name, [system], io)).toEqual({ ok: true, tool: system });
      expect(resolveTrustedToolAmong(name, [`/home/alice/.nix-profile/bin/${name}`, `${store}/xyz-${name}/bin/${name}`], io).ok).toBe(false);
    }
  });
});

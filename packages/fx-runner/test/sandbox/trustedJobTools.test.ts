/**
 * D#587 (CWE-426): the three programs the runner started from the FIRST copy on the path now come only from a place root alone can change:
 * the job sandbox's `bwrap` and `socat` (every job), the start-up probe's `bwrap` (outside any sandbox), and `tmux` (the watch).
 * Host facts are injected for made-up temp paths (the same seam as the scope tools); the source checks read the three files because no
 * daemon can be started here.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bashSandboxUnusable } from "../../src/engines/claude/bashSandboxProbe.js";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import type { SandboxRefused } from "../../src/sandbox/platform.js";
import { probeSandbox, sandboxLaunch, type SandboxProbeInput } from "../../src/sandbox/probe.js";
import { resolveSandboxTools } from "../../src/sandbox/select.js";
import { findTrustedTmux } from "../../src/watch/tmux.js";
import { fakeSandboxHost } from "../helpers/fakeSandboxHost.js";

type Facts = { uid: number; mode: number };
const made: string[] = [];
function toolDir(names: readonly string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxjobtools-"));
  made.push(dir);
  for (const name of names) {
    writeFileSync(path.join(dir, name), "#!/bin/sh\n");
    chmodSync(path.join(dir, name), 0o755);
  }
  return dir;
}
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const good = toolDir(["bwrap", "socat", "tmux"]);
const bad = toolDir(["bwrap", "socat", "tmux"]);
const search = (...dirs: string[]) => dirs.join(path.delimiter);
const linux = { platform: "linux", osrelease: "6.8.0-45-generic" };

/** The login owns everything under `bad`; everything else is root's and closed. */
const loginOwned = (t: string): Facts | undefined => (t === bad || t.startsWith(`${bad}/`) ? { uid: 1000, mode: 0o100755 } : undefined);
const groupWritable = (t: string): Facts | undefined => (t.startsWith(`${bad}/`) ? { uid: 0, mode: 0o100775 } : undefined);
const seam = (over: (t: string) => Facts | undefined) => ({ testOnlyRealPath: (f: string) => f, testOnlySkipLinkWalk: true as const, stat: (t: string): Facts => over(t) ?? { uid: 0, mode: t === good || t === bad ? 0o040755 : 0o100755 } });
const ioWith = (over: (t: string) => Facts | undefined) => trustIo(seam(over));
const codeOf = (run: () => unknown): { code: string; message: string } => {
  try {
    run();
  } catch (error) {
    return { code: (error as SandboxRefused).code, message: (error as Error).message };
  }
  return { code: "no refusal", message: "" };
};

describe("the job sandbox's bwrap and socat", () => {
  it("a login-owned or group-writable copy earlier on the path is skipped; the trusted copy later is the one used", () => {
    for (const early of [loginOwned, groupWritable]) {
      const tools = resolveSandboxTools(search(bad, good), linux, ioWith(early));
      expect(tools).toEqual({ bwrap: path.join(good, "bwrap"), socat: path.join(good, "socat") });
    }
  });

  it("with no trusted copy the tool is refused with one path-free sentence, bwrap and socat alike; there is no fall back to the untrusted copy", () => {
    const refusedBwrap = codeOf(() => resolveSandboxTools(search(bad), linux, ioWith(loginOwned)));
    expect(refusedBwrap.code).toBe("bubblewrap_untrusted");
    expect(refusedBwrap.message).toContain("bwrap is not owned by root: install the system package for it");
    expect(refusedBwrap.message).not.toContain(bad);
    // bwrap is trusted but socat only has a login-owned copy: still a refusal, for socat
    const onlySocatBad = (t: string): Facts | undefined => (t.startsWith(`${bad}/socat`) ? { uid: 1000, mode: 0o100755 } : undefined);
    const mixed = toolDir(["bwrap"]);
    const refusedSocat = codeOf(() => resolveSandboxTools(search(mixed, bad), linux, ioWith(onlySocatBad)));
    expect(refusedSocat.code).toBe("socat_untrusted");
    expect(refusedSocat.message).toContain("socat is not owned by root");
    expect(refusedSocat.message).not.toContain(bad);
  });

  it("a tool that is simply absent keeps its old refusal (nothing was refused for trust)", () => {
    expect(codeOf(() => resolveSandboxTools(search(toolDir([])), linux, ioWith(() => undefined))).code).toBe("bubblewrap_missing");
    expect(codeOf(() => resolveSandboxTools(search(toolDir(["bwrap"])), linux, ioWith(() => undefined))).code).toBe("socat_missing");
  });

  it("the NixOS system profile is accepted, and the same store program reached from anywhere else is not", () => {
    const profile = toolDir(["bwrap", "socat"]);
    const store = ["", "nix", "store"].join("/");
    const real = (name: string) => `${store}/abc-${name}/bin/${name}`;
    const stat = (t: string): Facts => (t === store ? { uid: 0, mode: 0o041775 } : t === real("bwrap") || t === real("socat") ? { uid: 0, mode: 0o100555 } : { uid: 0, mode: 0o040755 });
    const mk = () => trustIo({ testOnlyRealPath: (t) => (["bwrap", "socat"].includes(path.basename(t)) ? real(path.basename(t)) : t), testOnlySkipLinkWalk: true, stat, trustedStoreDirs: [profile], readHead: () => Buffer.from("#!/bi") });
    expect(resolveSandboxTools(profile, linux, mk())).toEqual({ bwrap: path.join(profile, "bwrap"), socat: path.join(profile, "socat") });
    const elsewhere = codeOf(() => resolveSandboxTools(bad, linux, mk()));
    expect(elsewhere.code).toBe("bubblewrap_untrusted");
    expect(elsewhere.message).toContain("is in the Nix store but was not reached through the system profile");
  });

  it("a directory called bwrap earlier on the path is not a candidate and does not hide the real tool behind it", () => {
    const odd = toolDir([]);
    mkdirSync(path.join(odd, "bwrap"));
    expect(resolveSandboxTools(search(odd, good), linux, ioWith(() => undefined))).toEqual({ bwrap: path.join(good, "bwrap"), socat: path.join(good, "socat") });
    expect(codeOf(() => resolveSandboxTools(search(odd), linux, ioWith(() => undefined))).code).toBe("bubblewrap_missing");
  });

  it("macOS needs neither tool and is never judged", () => {
    expect(resolveSandboxTools("", { platform: "darwin" }, ioWith(loginOwned))).toBeUndefined();
  });
});

describe("the job does not run unsandboxed when no copy is trusted", () => {
  const INPUT: SandboxProbeInput = { platform: "linux", home: "/home/jane", stateDir: "/home/jane/.fx-runner", binaryDir: "/home/jane/.local/bin", searchPath: bad };
  it("the launch is refused with the sentence (probe_failed_other, path-free) and the probe starts nothing, so the claim gate holds", async () => {
    const host = fakeSandboxHost();
    host.testOnlyTrust = seam(loginOwned);
    const launch = sandboxLaunch(INPUT, {}, bad, ["true"], host);
    expect(launch).toMatchObject({ ok: false, result: { ok: false, reason: "probe_failed_other", detail: expect.stringContaining("the job sandbox is off: bwrap is not owned by root") } });
    expect(JSON.stringify(launch)).not.toContain(bad);
    expect(await probeSandbox(INPUT, host)).toMatchObject({ ok: false, reason: "probe_failed_other" });
    expect(host.calls).toEqual([]);
    // the same machine with a trusted copy later on the path starts the trusted one, never the planted one
    const both = fakeSandboxHost();
    both.testOnlyTrust = seam(loginOwned);
    expect(await probeSandbox({ ...INPUT, searchPath: search(bad, good) }, both)).toMatchObject({ ok: true });
    expect(both.calls[0]!.command).toBe(path.join(good, "bwrap"));
  });
});

describe("the start-up probe's bwrap (started outside any sandbox)", () => {
  const settings = { permissions: { deny: [] as string[] } };
  const scratch = path.join(os.tmpdir(), "fxjobtools-probe-scratch");
  it("judges the FIRST copy on the agent's PATH, the one the CLI starts by name: a trusted first copy runs, an untrusted first copy with a trusted one behind it ends the run and starts nothing", async () => {
    const ran: string[] = [];
    const run = async (file: string) => (ran.push(file), { code: 0 });
    expect(await bashSandboxUnusable(settings, "/ws", { PATH: search(good, bad) }, scratch, run, ioWith(loginOwned))).toBe(false);
    expect(ran).toEqual([path.join(good, "bwrap")]);
    ran.length = 0;
    expect(await bashSandboxUnusable(settings, "/ws", { PATH: search(bad, good) }, scratch, run, ioWith(loginOwned))).toBe(true);
    expect(ran).toEqual([]);
  });
  it("an untrusted socat first on the PATH ends the run too (the CLI starts it by name as well)", async () => {
    const onlySocatBad = toolDir(["socat"]);
    const run = async () => ({ code: 0 });
    const mixed = (t: string): Facts | undefined => (t.startsWith(`${onlySocatBad}/`) ? { uid: 1000, mode: 0o100755 } : undefined);
    expect(await bashSandboxUnusable(settings, "/ws", { PATH: search(onlySocatBad, good) }, scratch, run, ioWith(mixed))).toBe(true);
  });
  it("with only an untrusted copy it starts nothing and ends the run (sandbox_unusable), never judging on the planted copy", async () => {
    const ran: string[] = [];
    const run = async (file: string) => (ran.push(file), { code: 1, stderr: "" });
    expect(await bashSandboxUnusable(settings, "/ws", { PATH: bad }, scratch, run, ioWith(loginOwned))).toBe(true);
    expect(ran).toEqual([]);
  });
  it("no bwrap at all (macOS) is still not this check's to judge", async () => {
    expect(await bashSandboxUnusable(settings, "/ws", { PATH: toolDir([]) }, scratch, async () => ({ code: 1, stderr: "bwrap: x" }), ioWith(() => undefined))).toBe(false);
  });
});

describe("tmux for the watch", () => {
  it("skips a login-owned earlier copy, and the trusted one later is used", () => {
    expect(findTrustedTmux(search(bad, good), ioWith(loginOwned))).toEqual({ ok: true, tmux: path.join(good, "tmux") });
  });
  it("with no trusted copy it refuses with a path-free sentence (the watch is off; jobs still run), and none at all is `missing`", () => {
    const refused = findTrustedTmux(bad, ioWith(loginOwned));
    expect(refused).toEqual({ ok: false, missing: false, reason: "tmux is not owned by root: install the system package for it" });
    expect(findTrustedTmux(toolDir([]), ioWith(() => undefined))).toMatchObject({ ok: false, missing: true });
  });
});

describe("no plain path lookup is left in the three places", () => {
  const src = (file: string) => readFileSync(path.join(__dirname, "../../src", file), "utf8");
  it("select.ts, bashSandboxProbe.ts and tmux.ts take the tool only through the trust rule", () => {
    for (const file of ["sandbox/select.ts", "engines/claude/bashSandboxProbe.ts", "watch/tmux.ts"]) {
      const text = src(file);
      expect(text, file).toContain("resolveTrustedToolAmong(");
      expect(text, file).not.toMatch(/findExecutable|findTmux\b/);
    }
    // the only plain lookup select.ts keeps is the has-it check of the tier test, which starts nothing
    expect(src("sandbox/select.ts").match(/accessSync\(/g)).toHaveLength(1);
    expect(src("engines/claude/bashSandboxProbe.ts")).not.toMatch(/accessSync|X_OK/);
    expect(src("watch/tmux.ts")).not.toMatch(/accessSync|X_OK|statSync/);
  });
  it("its callers use the trusted forms", () => {
    const run = src("commands/run.ts");
    expect(run).not.toMatch(/findTmux\b/);
    expect(run).toContain("findTrustedTmux(");
    expect(run).toContain("trustIo(host.sandbox.testOnlyTrust ?? {})");
    expect(src("commands/attach.ts")).not.toMatch(/findTmux\b/);
    expect(src("sandbox/probe.ts")).toContain("trustIo(host.testOnlyTrust ?? {})");
  });
});

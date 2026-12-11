import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { trustIo } from "../../src/sandbox/jobLimits.js";
import { appArmorBlocksUserns as probe } from "../../src/setup/usernsDetect.js";

type Run = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
type Facts = { uid: number; mode: number };
const ROOT_FILE: Facts = { uid: 0, mode: 0o100755 };
const made: string[] = [];
function toolDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fxuserns-"));
  made.push(dir);
  writeFileSync(path.join(dir, "bwrap"), "#!/bin/sh\n", { mode: 0o755 });
  return dir;
}
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
/** The kernel's answers replaced for made-up temp paths; `stat` says who owns what (root unless the test says otherwise). */
const ioWith = (stat: (t: string) => Facts | undefined) => trustIo({ testOnlyRealPath: (f) => f, testOnlySkipLinkWalk: true, stat: (t) => stat(t) ?? ROOT_FILE });
const good = toolDir();
const bad = toolDir();
const loginOwned = (t: string): Facts | undefined => (t === bad || t.startsWith(`${bad}/`) ? { uid: 1000, mode: 0o100755 } : undefined);
const appArmorBlocksUserns = (h: Parameters<typeof probe>[0], searchPath: string) => probe(h, searchPath, ioWith(() => undefined));

const host = (sysctl: string | undefined, outcome: Run | "throw") => {
  const calls: Array<{ command: string; args: readonly string[]; env: Record<string, string>; timeout: number }> = [];
  return {
    calls,
    host: {
      sysctl: async () => sysctl,
      run: async (command: string, args: readonly string[], env: Record<string, string>, timeout: number): Promise<Run> => {
        calls.push({ command, args, env, timeout });
        if (outcome === "throw") throw new Error("no start");
        return outcome;
      },
    },
  };
};
const DENIED: Run = { code: 1, stdout: "", stderr: "bwrap: setting up uid map: Permission denied\n", timedOut: false };

describe("appArmorBlocksUserns: the one fixed probe, started through the sandbox host", () => {
  it("is true only when the switch is on AND a bare bubblewrap prints the uid-map line; the command is fixed, with no shell and a bounded time", async () => {
    const h = host("1\n", DENIED);
    expect(await appArmorBlocksUserns(h.host, good)).toBe(true);
    expect(h.calls).toEqual([{ command: path.join(good, "bwrap"), args: ["--unshare-user", "--ro-bind", "/", "/", "true"], env: { PATH: good, LC_ALL: "C" }, timeout: 10_000 }]);
  });
  it("is false when the switch is off, absent or not 1, and the probe is then never run", async () => {
    for (const value of ["0", undefined, ""]) {
      const h = host(value, DENIED);
      expect(await appArmorBlocksUserns(h.host, good)).toBe(false);
      expect(h.calls).toEqual([]);
    }
  });
  it("is false for any other failure: another message, a timeout, a success, a start that fails or throws, no bubblewrap", async () => {
    for (const outcome of [{ ...DENIED, stderr: "bwrap: No such file or directory" }, { ...DENIED, timedOut: true }, { code: 0, stdout: "", stderr: "", timedOut: false }, { ...DENIED, code: null, stderr: "" }, "throw" as const]) {
      expect(await appArmorBlocksUserns(host("1", outcome).host, good)).toBe(false);
    }
    expect(await appArmorBlocksUserns(host("1", DENIED).host, path.join(good, "nowhere"))).toBe(false);
  });
});

describe("appArmorBlocksUserns: bubblewrap only from a place root alone can change", () => {
  it("a login-owned copy earlier on the path is skipped and the trusted one later is the one started", async () => {
    const h = host("1", DENIED);
    expect(await probe(h.host, [bad, good].join(path.delimiter), ioWith(loginOwned))).toBe(true);
    expect(h.calls.map((c) => c.command)).toEqual([path.join(good, "bwrap")]);
  });
  it("with no trusted copy the answer is 'not known' (false) and nothing is started", async () => {
    const h = host("1", DENIED);
    expect(await probe(h.host, bad, ioWith(loginOwned))).toBe(false);
    expect(h.calls).toEqual([]);
  });
  it("a group-writable copy is refused the same way", async () => {
    const h = host("1", DENIED);
    expect(await probe(h.host, bad, ioWith((t) => (t === path.join(bad, "bwrap") ? { uid: 0, mode: 0o100775 } : undefined)))).toBe(false);
    expect(h.calls).toEqual([]);
  });
  it("the NixOS system profile is accepted: a store program reached through it is started under the profile's own name", async () => {
    const profile = toolDir();
    const store = ["", "nix", "store"].join("/");
    const real = `${store}/abc-bubblewrap/bin/bwrap`;
    const stat = (t: string): Facts => (t === store ? { uid: 0, mode: 0o041775 } : t === real ? { uid: 0, mode: 0o100555 } : { uid: 0, mode: 0o040755 });
    const io = trustIo({ testOnlyRealPath: (t) => (path.basename(t) === "bwrap" ? real : t), testOnlySkipLinkWalk: true, stat, trustedStoreDirs: [profile], readHead: () => Buffer.from("#!/bi") });
    const h = host("1", DENIED);
    expect(await probe(h.host, profile, io)).toBe(true);
    expect(h.calls.map((c) => c.command)).toEqual([path.join(profile, "bwrap")]);
    // the same store program from a directory that is not the system profile does not count
    const h2 = host("1", DENIED);
    expect(await probe(h2.host, bad, trustIo({ testOnlyRealPath: io.realPath, testOnlySkipLinkWalk: true, stat, trustedStoreDirs: [profile], readHead: () => Buffer.from("#!/bi") }))).toBe(false);
    expect(h2.calls).toEqual([]);
  });
});

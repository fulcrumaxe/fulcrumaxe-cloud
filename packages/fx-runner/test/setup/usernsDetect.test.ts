import { describe, expect, it } from "vitest";
import { appArmorBlocksUserns } from "../../src/setup/usernsDetect.js";

type Run = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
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
    expect(await appArmorBlocksUserns(h.host, "/usr/bin/bwrap", "/usr/bin")).toBe(true);
    expect(h.calls).toEqual([{ command: "/usr/bin/bwrap", args: ["--unshare-user", "--ro-bind", "/", "/", "true"], env: { PATH: "/usr/bin", LC_ALL: "C" }, timeout: 10_000 }]);
  });
  it("is false when the switch is off, absent or not 1, and the probe is then never run", async () => {
    for (const value of ["0", undefined, ""]) {
      const h = host(value, DENIED);
      expect(await appArmorBlocksUserns(h.host, "/usr/bin/bwrap", "/usr/bin")).toBe(false);
      expect(h.calls).toEqual([]);
    }
  });
  it("is false for any other failure: another message, a timeout, a success, a start that fails or throws, no bubblewrap", async () => {
    for (const outcome of [{ ...DENIED, stderr: "bwrap: No such file or directory" }, { ...DENIED, timedOut: true }, { code: 0, stdout: "", stderr: "", timedOut: false }, { ...DENIED, code: null, stderr: "" }, "throw" as const]) {
      expect(await appArmorBlocksUserns(host("1", outcome).host, "/usr/bin/bwrap", "/usr/bin")).toBe(false);
    }
    expect(await appArmorBlocksUserns(host("1", DENIED).host, undefined, "/usr/bin")).toBe(false);
  });
});

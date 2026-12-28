import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { INSTALL_SCRIPT, installEnv, registryOnly } from "../src/depsInstall.js";
import { networkPolicy } from "../src/networkPolicy.js";
import { sdkNetworkPolicy } from "../src/vercelSandboxPort.js";

// A plain script, run by node with no build step: imported by path, so it has no declarations.
const check = await import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "../scripts/check-install-window.mjs")).href);

type Cmd = { cmd: string; args: string[]; env: Record<string, string> };
/** A sandbox whose firewall is the one the check hopes for, or has one hole. */
function sandbox(hole?: "publish" | "after" | "install") {
  let policy: unknown = "deny-all";
  const policies: unknown[] = [];
  const answer = (method: string, url: string) => {
    const open = policy === check.INSTALL_POLICY && new URL(url).host === "registry.npmjs.org";
    if (open && (method === "GET" || hole === "publish")) return { status: method === "GET" ? 200 : 401, bytes: 20 };
    if (open) return { status: 403, bytes: 0 };
    return hole === "after" && policy === check.AFTER_POLICY && url.includes("registry") ? { status: 200, bytes: 20 } : { error: "ECONNRESET" };
  };
  return {
    policies,
    writeFiles: async () => {},
    updateNetworkPolicy: async (next: unknown) => void policies.push((policy = next)),
    runCommand: async ({ cmd, args }: Cmd) => {
      const out = cmd === "node" ? JSON.stringify(answer(args[2]!, args[3]!)) : "";
      return { exitCode: hole === "install" && cmd === "sh" ? 1 : 0, stdout: async () => out, stderr: async () => "" };
    },
  };
}

describe("check-install-window.mjs", () => {
  it("uses the product's install policy, command and environment", () => {
    const rules = networkPolicy("executor", "team", { provider: "ai_gateway" }, "install");
    expect(check.INSTALL_POLICY).toStrictEqual(sdkNetworkPolicy(registryOnly(rules)));
    expect(check.INSTALL_SCRIPT).toBe(INSTALL_SCRIPT);
    expect(check.installEnv("/w")).toStrictEqual(installEnv("/w"));
  });

  it("passes with a line for each point when the firewall holds, and closes the window", async () => {
    const box = sandbox();
    const out = await check.runCheck(box);
    expect(out.code).toBe(0);
    expect(out.lines).toHaveLength(7);
    expect(out.lines.every((l: string) => l.startsWith("PASS "))).toBe(true);
    expect(box.policies).toStrictEqual([check.INSTALL_POLICY, check.AFTER_POLICY]);
  });

  it.each([["publish", "FAIL 2 "], ["after", "FAIL 4 "], ["install", "FAIL 1 "]] as const)("fails when the hole is %s", async (hole, line) => {
    const out = await check.runCheck(sandbox(hole));
    expect(out.code).toBe(1);
    expect(out.lines.some((l: string) => l.startsWith(line))).toBe(true);
  });

  it("asks with a program that runs: an address nothing listens on answers as no answer", async () => {
    const stdout = await new Promise<string>((resolve, reject) => execFile(process.execPath, ["-e", check.PROBE, "PUT", "http://127.0.0.1:1/x"], (e, o) => (e ? reject(e) : resolve(o))));
    expect(JSON.parse(stdout)).toMatchObject({ error: expect.any(String) });
  });
});

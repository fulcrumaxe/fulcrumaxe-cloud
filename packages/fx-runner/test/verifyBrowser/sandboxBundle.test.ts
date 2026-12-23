import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hasHighConfidenceSecret } from "@fulcrumaxe/runner-protocol";
import { FX_VERIFY_SERVER_SCRIPT, SANDBOX_VERIFY_TOOLS } from "@fx/runner";
import { describe, expect, it } from "vitest";
import { BUNDLE_TARGET, buildVerifyServerModule } from "../../scripts/build-sandbox-verify.mjs";
import { SANDBOX_FIREWALL_CA_FILE } from "../../src/verifyBrowser/firewallCa.js";
import { authorityFile } from "./authorityFile.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";

/** D#6 P4a: the script the cloud writes into a sandbox is this package's browser server, built. */
describe("the sandbox's copy of the browser server", () => {
  it("is what the source builds to today (run scripts/build-sandbox-verify.mjs after a change)", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(BUNDLE_TARGET, "utf8") === (await buildVerifyServerModule())).toBe(true);
  });

  it("holds no credential-shaped value and reads nothing from the process environment", () => {
    expect(hasHighConfidenceSecret(FX_VERIFY_SERVER_SCRIPT)).toBe(false);
    expect(FX_VERIFY_SERVER_SCRIPT).not.toContain("process.env");
  });

  /** Runs a copy of the script alone, from another directory, with an empty environment, and asks it for its tools. */
  async function listTools(script: string): Promise<{ code: number | null; out: string; err: string }> {
    const dir = tempDir("vb-bundle-", tmpRoot());
    writeFileSync(path.join(dir, "verify-server.mjs"), script);
    const child = spawn(process.execPath, [path.join(dir, "verify-server.mjs"), "--base-url", "https://app.example.test", "--job-dir", dir, "--storage-state", path.join(dir, "state.json")], { cwd: dir, env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (err += c.toString()));
    child.stdin.on("error", () => undefined); // a script that stops at once closes it
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, out, err };
  }

  it("runs alone from another directory and offers exactly the allowed tools", async () => {
    // The certificate's place is fixed in the script, and only a sandbox has it: this copy is pointed at a stand-in.
    // The bundler breaks long strings with a backslash at the end of the line; joined again, the place is written once.
    const joined = FX_VERIFY_SERVER_SCRIPT.replaceAll("\\\n", "");
    expect(joined.split(SANDBOX_FIREWALL_CA_FILE)).toHaveLength(2);
    const { code, out, err } = await listTools(joined.replace(SANDBOX_FIREWALL_CA_FILE, authorityFile()));
    expect([code, err]).toEqual([0, ""]);
    const tools = (JSON.parse(out) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.map((t) => `mcp__fxverify__${t.name}`).sort()).toEqual([...SANDBOX_VERIFY_TOOLS].sort());
  });

  it.skipIf(existsSync(SANDBOX_FIREWALL_CA_FILE))("stops with the reason where the certificate file is missing", async () => {
    const { code, out, err } = await listTools(FX_VERIFY_SERVER_SCRIPT);
    expect(code).not.toBe(0);
    expect(out).toBe("");
    expect(err).toContain(`firewall certificate: cannot read ${SANDBOX_FIREWALL_CA_FILE}`);
  });
});

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { hasHighConfidenceSecret } from "@fulcrumaxe/runner-protocol";
import { FX_VERIFY_SERVER_SCRIPT, SANDBOX_VERIFY_TOOLS } from "@fx/runner";
import { describe, expect, it } from "vitest";
import { BUNDLE_TARGET, buildVerifyServerModule } from "../../scripts/build-sandbox-verify.mjs";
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

  it("runs alone from another directory and offers exactly the allowed tools", async () => {
    const dir = tempDir("vb-bundle-", tmpRoot());
    writeFileSync(path.join(dir, "verify-server.mjs"), FX_VERIFY_SERVER_SCRIPT);
    const child = spawn(process.execPath, [path.join(dir, "verify-server.mjs"), "--base-url", "https://app.example.test", "--job-dir", dir, "--storage-state", path.join(dir, "state.json")], { cwd: dir, env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (err += c.toString()));
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect([code, err]).toEqual([0, ""]);
    const tools = (JSON.parse(out) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.map((t) => `mcp__fxverify__${t.name}`).sort()).toEqual([...SANDBOX_VERIFY_TOOLS].sort());
  });
});

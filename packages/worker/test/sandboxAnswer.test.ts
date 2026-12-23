import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { sandboxVerdict } from "@fx/pipeline";
import { SANDBOX_VERIFY_METHOD, VERIFY_ANSWER_MAX_BYTES, VERIFY_ANSWER_SCRIPT, parseVerifyAnswerOutput, sandboxAnswerEnvelope, sandboxVerifyMcpConfig } from "@fx/runner";
import { afterAll, describe, expect, it } from "vitest";
import { startSandboxVerifyServer } from "../../fx-runner/src/verifyBrowser/sandbox.js";
import { authorityFile } from "../../fx-runner/test/verifyBrowser/authorityFile.js";
import { BASE, FakeDriver, type Rpc } from "../../fx-runner/test/verifyBrowser/harness.js";

/** D#6 P4b: the file the sandbox's browser server really writes, through the read command and the verdict. Only the browser is fake. */
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "p4b-e2e-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("from the browser server's answer file to the verdict", () => {
  it("verifies what the server wrote, and only with a record of refusals", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    startSandboxVerifyServer({
      argv: ["--base-url", BASE, "--job-dir", dir, "--storage-state", "/unused/state.json"],
      input,
      output,
      redactShapes,
      playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false },
      executablePath: "/nonexistent/chrome",
      firewallCaFile: authorityFile(),
      openDriver: async (cfg) => Object.assign(new FakeDriver({ "/items": { text: "3 items listed", elements: [] } }, cfg), { identity: async () => "octo" }),
    });
    const replies: Array<(m: Rpc) => void> = [];
    let buffer = "";
    output.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) replies.shift()!(JSON.parse(line) as Rpc);
    });
    const call = (name: string, args: unknown = {}) =>
      new Promise<Rpc>((resolve) => {
        replies.push(resolve);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    await call("begin_journey", { id: "c1" });
    await call("open", { path: "/items" });
    await call("snapshot");
    await call("reload");
    const accepted = await call("submit_answer", {
      envelope: { journeys: [{ id: "c1", result: "pass", steps: [{ did: "opened the list", dom_fact: "3 items listed" }], console_errors: 0, undo_checked: true, reloaded: true }] },
    });
    expect(accepted.result.isError).toBe(false);
    input.end();

    const config = path.join(dir, "mcp.json");
    writeFileSync(config, JSON.stringify(sandboxVerifyMcpConfig({ method: SANDBOX_VERIFY_METHOD, baseUrl: BASE })));
    const out = execFileSync(process.execPath, ["-e", VERIFY_ANSWER_SCRIPT, path.join(dir, "answer.json"), String(VERIFY_ANSWER_MAX_BYTES), config], { encoding: "utf8" });
    const record = sandboxAnswerEnvelope("run-1", parseVerifyAnswerOutput(out));
    const journeys = [{ id: "c1", source: "criterion" as const, text: "The list shows its count" }];
    const judge = (refusals: Record<string, number> | null) => sandboxVerdict(journeys, record, { runId: "run-1", origin: BASE, testAccountLabel: "octo", refusals }).input;
    expect(judge({})).toMatchObject({ status: "verified" });
    expect(judge(null)).toMatchObject({ status: "unverified" });
  }, 30_000);
});

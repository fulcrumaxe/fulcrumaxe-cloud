import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { HIGH_CONFIDENCE_SHAPES, redactShapes, TOKEN_SHAPE_PATTERN_SOURCES } from "@fulcrumaxe/runner-protocol";
import { sandboxVerdict } from "@fx/pipeline";
import { SANDBOX_ANSWER_KEY, SANDBOX_VERIFY_METHOD, VERIFY_ANSWER_MAX_BYTES, VERIFY_ANSWER_SCRIPT, parseVerifyAnswerOutput, sandboxAnswerEnvelope, sandboxVerifyMcpConfig } from "@fx/runner";
import { afterAll, describe, expect, it } from "vitest";
import type { DriverConfig } from "../../fx-runner/src/verifyBrowser/driver.js";
import type { RefusalLog } from "../../fx-runner/src/verifyBrowser/refusals.js";
import { startSandboxVerifyServer } from "../../fx-runner/src/verifyBrowser/sandbox.js";
import { authorityFile } from "../../fx-runner/test/verifyBrowser/authorityFile.js";
import { BASE, FakeDriver, type Rpc } from "../../fx-runner/test/verifyBrowser/harness.js";

/** D#6 P4b: the file the sandbox's browser server really writes, through the read command and the verdict. Only the browser is fake. */
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "p4b-e2e-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What the page sends: on a click, and while the server is asking who is signed in. */
interface Traffic {
  click?: (log: RefusalLog) => void;
  during?: (log: RefusalLog) => void;
}
const sent = (log: RefusalLog, method: string, p: string, status?: number): void => {
  const request = { method: () => method, url: () => `${BASE}${p}`, isNavigationRequest: () => false };
  log.sent(request, true);
  if (status !== undefined) log.answered(request, status, true);
};

/** A run of the real browser server, to its answer file, then the read command and the record the cloud stores. */
async function storedRecord(steps: (call: (name: string, args?: unknown) => Promise<Rpc>) => Promise<unknown>, submitted: unknown, traffic: Traffic = {}) {
  const jobDir = mkdtempSync(path.join(dir, "job-"));
  const input = new PassThrough();
  const output = new PassThrough();
  startSandboxVerifyServer({
    argv: ["--base-url", BASE, "--job-dir", jobDir, "--storage-state", "/unused/state.json"],
    input,
    output,
    redactShapes,
    splitShapes: { tokenSources: TOKEN_SHAPE_PATTERN_SOURCES, shapes: HIGH_CONFIDENCE_SHAPES },
    playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false },
    executablePath: "/nonexistent/chrome",
    firewallCaFile: authorityFile(),
    // Only the browser is fake: a click sends one write, which the app refuses, into the same log the real driver fills.
    openDriver: async (cfg: DriverConfig) => {
      const write = { method: () => "POST", url: () => `${BASE}/api/now`, isNavigationRequest: () => false };
      const click = async (): Promise<void> => {
        if (traffic.click !== undefined) return traffic.click(cfg.refusals!);
        cfg.refusals!.sent(write, true);
        cfg.refusals!.answered(write, 403, true);
      };
      // The identity call is held open while the page goes on: what `during` does happens inside it, after the server's last quiet moment.
      const identity = async (): Promise<string> => {
        await new Promise((resolve) => setImmediate(resolve));
        traffic.during?.(cfg.refusals!);
        return "octo";
      };
      return Object.assign(new FakeDriver({ "/items": { text: "3 items listed", elements: [] } }, cfg), { identity, click });
    },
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
  await steps(call);
  const accepted = await call("submit_answer", { envelope: { journeys: [submitted] } });
  expect(accepted.result.isError).toBe(false);
  input.end();

  const config = path.join(jobDir, "mcp.json");
  writeFileSync(config, JSON.stringify(sandboxVerifyMcpConfig({ method: SANDBOX_VERIFY_METHOD, baseUrl: BASE })));
  const out = execFileSync(process.execPath, ["-e", VERIFY_ANSWER_SCRIPT, path.join(jobDir, "answer.json"), String(VERIFY_ANSWER_MAX_BYTES), config], { encoding: "utf8" });
  return sandboxAnswerEnvelope("run-1", parseVerifyAnswerOutput(out));
}

const judge = (persistence: "view_only" | undefined, envelope: unknown) =>
  sandboxVerdict([{ id: "b", source: "criterion", text: "The list shows its count", ...(persistence ? { persistence } : {}) }], envelope, { runId: "run-1", origin: BASE, testAccountLabel: "octo" }).input;
const passed = (reloaded: boolean) => ({ id: "b", result: "pass", steps: [{ did: "read the list", dom_fact: "3 items listed" }], console_errors: 0, undo_checked: true, reloaded });

describe("from the browser server's answer file to the verdict", () => {
  it.each(["view_only", undefined] as const)("a clean journey (%s) verifies, and only with the server's record of refusals", async (persistence) => {
    const record = await storedRecord(async (call) => {
      await call("begin_journey", { id: "b" });
      await call("open", { path: "/items" });
      await call("snapshot");
      await call("reload");
    }, passed(true));
    expect(judge(persistence, record)).toMatchObject({ status: "verified" });
    const unrecorded = structuredClone(record) as unknown as Record<string, { answer: { refusals?: unknown } }>;
    delete unrecorded[SANDBOX_ANSWER_KEY]!.answer.refusals;
    expect(judge(persistence, unrecorded)).toMatchObject({ status: "unverified" });
  }, 30_000);

  it.each(["view_only", undefined] as const)("a click refused under an id the row does not have blocks its journey (%s)", async (persistence) => {
    const record = await storedRecord(async (call) => {
      await call("begin_journey", { id: "scratch" });
      await call("open", { path: "/items" });
      await call("click", { ref: "e1" });
      await call("begin_journey", { id: "b" });
      await call("snapshot");
    }, passed(false));
    expect(judge(persistence, record)).toMatchObject({ status: "unverified", reason: "journey_blocked", detail: "person_step", result: [{ id: "b", result: "blocked", refused: ["POST /api/now"] }] });
  }, 30_000);

  const run = (traffic: Traffic) =>
    storedRecord(async (call) => {
      await call("begin_journey", { id: "b" });
      await call("open", { path: "/items" });
      await call("click", { ref: "e1" });
      await call("snapshot");
      await call("reload");
    }, passed(true), traffic);

  it.each([
    // Answered 304 before, so only the note taken at the quiet moment can let the next one go.
    ["a timed refresh that starts during the identity call", { click: (log) => sent(log, "GET", "/api/feed", 304), during: (log) => sent(log, "GET", "/api/feed") }],
    ["a read held open whose path was answered 2xx before", { click: (log) => { sent(log, "GET", "/api/poll?n=1", 200); sent(log, "GET", "/api/poll?n=2"); } }],
    ["an event stream, answered and never finished", { click: (log) => sent(log, "GET", "/api/stream", 200) }],
  ] as Array<[string, Traffic]>)("%s leaves the journey verified", async (_name, traffic) => {
    expect(judge(undefined, await run(traffic))).toMatchObject({ status: "verified" });
  }, 30_000);

  it.each([
    ["a 403 that arrives during the identity call", { click: () => undefined, during: (log) => sent(log, "GET", "/api/late", 403) }, "person_step"],
    ["a write sent during the identity call", { click: () => undefined, during: (log) => sent(log, "POST", "/api/save") }, "request_not_completed"],
    ["a read still unanswered from before", { click: (log) => sent(log, "GET", "/api/slow") }, "request_not_completed"],
    ["a read held open whose path was only answered 304", { click: (log) => { sent(log, "GET", "/api/poll", 304); sent(log, "GET", "/api/poll"); } }, "request_not_completed"],
  ] as Array<[string, Traffic, string]>)("%s blocks the journey", async (_name, traffic, detail) => {
    expect(judge(undefined, await run(traffic))).toMatchObject({ status: "unverified", reason: "journey_blocked", detail });
  }, 30_000);
});

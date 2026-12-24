import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { authorityFile } from "./authorityFile.js";
import { BASE, FakeDriver, rig, type FakePage, type Rpc } from "./harness.js";
import { SPLIT_SHAPES } from "./planted.js";

/** D#6: console errors are counted by the server, journey by journey; a request that was refused is not one of them, and the tester's own number is not used. */
const PAGES: Record<string, FakePage> = { "/": { text: "Runs", elements: [] } };
const blocked = (id: string, errors: number) => ({ id, result: "blocked", steps: [], console_errors: errors, undo_checked: false, reloaded: false });

describe("console errors by journey", () => {
  it("writes each journey's own count, whatever the answer says", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    const page = r.driver()!.cfg!;
    page.onConsole("error", "boom");
    page.onConsole("error", "Failed to load resource: the server responded with a status of 403 (Forbidden)", true);
    page.onConsole("warning", "careful");
    const first = await r.call("console");
    expect(first.text).toContain("console_errors: 1");
    expect(first.text).toContain("refused_requests_not_counted: 1");
    await r.call("begin_journey", { id: "c2" });
    const second = await r.call("console");
    expect(second.text).toContain("console_errors: 0");
    expect(second.text).not.toContain("boom");
    page.onConsole("error", "one");
    page.onConsole("error", "two");
    // c3 was never begun, so nothing was counted for it.
    expect((await r.call("submit_answer", { envelope: { journeys: [blocked("c1", 17), blocked("c2", 17), blocked("c3", 17)] } })).isError).toBe(false);
    const written = JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { journeys: Array<{ id: string; console_errors: number }> };
    expect(written.journeys.map((j) => [j.id, j.console_errors])).toEqual([["c1", 1], ["c2", 2], ["c3", 0]]);
    await r.server.stop();
  });

  it("keeps the page's own error visible however many refusals come first", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    for (let i = 0; i < 8; i++) r.driver()!.cfg!.onConsole("error", "Failed to load resource: the server responded with a status of 403 (Forbidden)", true);
    r.driver()!.cfg!.onConsole("error", "boom");
    expect((await r.call("console")).text).toContain("boom");
    await r.server.stop();
  });

  it("a handed-back answer carries the server's count, which later calls only raise", async () => {
    const r = rig(PAGES, { needsReload: new Set(["c1"]) }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    const count = () => (JSON.parse(readFileSync(path.join(r.jobDir, "answer.json"), "utf8")) as { journeys: Array<{ console_errors: number }> }).journeys[0]!.console_errors;
    const passed = { id: "c1", result: "pass", steps: [{ did: "looked", dom_fact: "Runs" }], console_errors: 17, undo_checked: true, reloaded: true };
    r.driver()!.cfg!.onConsole("error", "one");
    expect((await r.call("submit_answer", { envelope: { journeys: [passed] } })).text).toContain("answer_handed_back");
    expect(count()).toBe(1);
    r.driver()!.cfg!.onConsole("error", "two");
    await r.call("snapshot");
    expect(count()).toBe(2);
    await r.call("submit_answer", { envelope: { journeys: [{ ...passed, result: "fail", steps: [{ did: "looked", dom_fact: "never read" }] }] } });
    expect(count()).toBe(2);
    await r.server.stop();
  });

  it("passes the browser's refusal mark through the sandbox entry", async () => {
    const jobDir = tempDir("vb-errors-", tmpRoot());
    const input = new PassThrough();
    const output = new PassThrough();
    let driver: FakeDriver | undefined;
    const server = startSandboxVerifyServer({
      argv: ["--base-url", BASE, "--job-dir", jobDir, "--storage-state", "/unused/state.json"],
      input,
      output,
      redactShapes,
      splitShapes: SPLIT_SHAPES,
      playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false },
      executablePath: "/nonexistent/chrome",
      firewallCaFile: authorityFile(),
      openDriver: async (cfg) => (driver = new FakeDriver(PAGES, cfg)),
    });
    const call = (name: string, args?: unknown) =>
      new Promise<string>((resolve) => {
        output.once("data", (chunk) => resolve((JSON.parse(String(chunk)) as Rpc).result.content[0]!.text));
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    await call("begin_journey", { id: "c1" });
    await call("open", { path: "/" });
    driver!.cfg!.onConsole("error", "Failed to load resource: the server responded with a status of 403 (Forbidden)", true);
    driver!.cfg!.onConsole("error", "boom");
    expect(await call("submit_answer", { envelope: { journeys: [blocked("c1", 0)] } })).toBe("answer accepted");
    await server.stop();
    expect((JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8")) as { journeys: Array<{ console_errors: number }> }).journeys[0]!.console_errors).toBe(1);
  });
});

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { startVerifyBrowserServer } from "../../src/verifyBrowser/server.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { authorityFile } from "./authorityFile.js";
import { BASE, FakeDriver, type FakePage, type Rpc } from "./harness.js";
import { SPLIT_SHAPES } from "./planted.js";

/** D#6: the sandbox's browser server takes finished journeys one by one (`more: true`), and keeps what was saved. A runner's server does not. */
const PAGES: Record<string, FakePage> = { "/items": { text: "Status Ready", elements: [] }, "/panel": { text: "Status Ready", elements: [{ name: "Details", tag: "button" }] } };
const entry = (id: string, result = "pass") => ({ id, result, steps: [{ did: "looked", dom_fact: "Status Ready" }], console_errors: 0, undo_checked: true, reloaded: false });

function rig(sandbox: boolean, drivers: FakeDriver[] = []) {
  const jobDir = tempDir("vb-saving-", tmpRoot());
  const input = new PassThrough();
  const output = new PassThrough();
  const openDriver = async () => {
    drivers.push(new FakeDriver(PAGES));
    return drivers.at(-1)!;
  };
  const server = sandbox
    ? startSandboxVerifyServer({ argv: ["--base-url", BASE, "--job-dir", jobDir, "--storage-state", "/unused"], input, output, redactShapes, splitShapes: SPLIT_SHAPES, playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false }, executablePath: "/nonexistent", firewallCaFile: authorityFile(), openDriver })
    : startVerifyBrowserServer({ baseUrl: BASE, jobDir, input, output, hostEnv: {}, executablePath: "/nonexistent", openDriver });
  const waiting: Array<(m: Rpc) => void> = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) waiting.shift()!(JSON.parse(line) as Rpc);
  });
  const rpc = (method: string, params?: unknown) =>
    new Promise<Rpc>((resolve) => {
      waiting.push(resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
    });
  const call = async (name: string, args?: unknown) => (await rpc("tools/call", { name, arguments: args })).result.content[0]!.text;
  const look = async (id: string) => {
    await call("begin_journey", { id });
    await call("open", { path: "/items" });
    await call("snapshot");
  };
  const submit = (journeys: unknown[], more?: boolean) => call("submit_answer", { envelope: { journeys }, ...(more === undefined ? {} : { more }) });
  const file = path.join(jobDir, "answer.json");
  const written = () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { partial?: boolean; journeys: Array<{ id: string; result: string }> }) : undefined);
  const results = () => written()?.journeys.map((j) => `${j.id}:${j.result}`);
  const schema = async () => JSON.stringify((await rpc("tools/list")).result);
  const send = (args: Record<string, unknown>) => call("submit_answer", { ...args, more: true });
  return { server, call, look, submit, send, written, results, schema };
}

describe("saving finished journeys one by one", () => {
  it("writes each save as a partial answer, and only the final call drops the mark", async () => {
    const r = rig(true);
    await r.look("c1");
    expect(await r.submit([entry("c1")], true)).toBe("saved 1 journeys, not final");
    expect(r.written()!.partial).toBe(true);
    await r.look("c2");
    // A later save holds only what is new; what was saved stays.
    expect(await r.submit([entry("c2")], true)).toBe("saved 2 journeys, not final");
    expect(r.results()).toEqual(["c1:pass", "c2:pass"]);
    expect(r.written()!.partial).toBe(true);
    expect(await r.submit([entry("c1"), entry("c2")])).toBe("answer accepted");
    expect(r.written()!.partial).toBeUndefined();
    await r.server.stop();
  });

  it("says which saved passes an unreadable submit took back, keeps them taken back, and takes them when sent again", async () => {
    const r = rig(true);
    await r.look("c1");
    await r.submit([entry("c1")], true);
    expect(await r.send({ envelope: "{ not json" })).toContain("could not be read: c1. Send each of them again.");
    expect(r.results()).toEqual(["c1:blocked"]);
    await r.look("c2");
    // A later save of new points only leaves it taken back.
    expect(await r.submit([entry("c2")], true)).toBe("saved 2 journeys, not final");
    expect(r.results()).toEqual(["c1:blocked", "c2:pass"]);
    await r.look("c1");
    await r.submit([entry("c1")], true);
    expect(r.results()).toEqual(["c1:pass", "c2:pass"]);
    await r.server.stop();
  });

  it("keeps a saved fail, says so, and never drops a saved journey", async () => {
    const r = rig(true);
    await r.look("c1");
    await r.submit([entry("c1", "fail")], true);
    await r.look("c2");
    expect(await r.submit([entry("c1", "pass"), entry("c2")], true)).toContain("saved as fail before and still fail: c1");
    expect(r.results()).toEqual(["c1:fail", "c2:pass"]);
    expect(await r.submit([entry("c2")])).toBe("answer accepted");
    expect(r.results()).toEqual(["c1:fail", "c2:pass"]);
    await r.server.stop();
  });

  it("does not save a journey that was never begun", async () => {
    const r = rig(true);
    await r.look("c1");
    // One with a page fact is already refused (`dom_fact_not_seen`); one without is left out of the save.
    expect(await r.submit([entry("c1"), { ...entry("c9", "blocked"), steps: [] }], true)).toContain("not saved, call begin_journey first: c9");
    expect(r.results()).toEqual(["c1:pass"]);
    await r.server.stop();
  });

  it("says itself which journeys read a fact again after a reload that came after they acted", async () => {
    const r = rig(true);
    const seen = () => (r.written() as { seen_after_reload?: string[] }).seen_after_reload;
    await r.look("c1");
    // A reload before anything was done shows nothing about what was done.
    await r.call("reload");
    await r.call("snapshot");
    await r.call("press", { key: "Enter" });
    await r.call("snapshot");
    await r.submit([entry("c1")], true);
    expect(seen()).toEqual([]);
    await r.call("reload");
    await r.call("snapshot");
    await r.submit([entry("c1")], true);
    expect(seen()).toEqual(["c1"]);
    // A journey that only looked has none, however often it reloads.
    await r.look("c2");
    await r.call("reload");
    await r.call("snapshot");
    await r.submit([entry("c2")], true);
    expect(seen()).toEqual(["c1"]);
    // It says too where the tester acted: c2 only opened and read.
    expect((r.written() as { acted?: string[] }).acted).toEqual(["c1"]);
    await r.server.stop();
    const runner = rig(false);
    await runner.look("c1");
    await runner.submit([entry("c1")]);
    expect(runner.written()).not.toHaveProperty("seen_after_reload");
    await runner.server.stop();
  });

  it.each([
    ["written to the server", true],
    ["kept in the browser", false],
  ])("a save after the reload is not seen, a reload after the save is (%s)", async (_name, sends) => {
    const drivers: FakeDriver[] = [];
    const r = rig(true, drivers);
    const seen = () => (r.written() as { seen_after_reload?: string[] }).seen_after_reload;
    const save = async () => {
      await r.call("press", { key: "Enter" });
      if (sends) drivers[0]!.write();
    };
    const read = async () => {
      await r.call("snapshot");
      await r.submit([entry("c1")], true);
      return seen();
    };
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/panel" });
    await r.call("snapshot");
    // Act, reload, act again, read: the second change was never reloaded.
    await save();
    await r.call("reload");
    await save();
    expect(await read()).toEqual([]);
    // Act, act, reload, read.
    await r.call("reload");
    expect(await read()).toEqual(["c1"]);
    // A click after the reload that writes nothing: where the change sent a write it is only a look, where nothing was sent it may be the change itself.
    await r.call("click", { ref: "e1" });
    expect(await read()).toEqual(sends ? ["c1"] : []);
    expect(drivers[0]!.calls.filter((c) => c.startsWith("click"))).toHaveLength(1);
    await r.server.stop();
  });

  it("a last key press after the last reload leaves the point unread, and one more reload and read sees it", async () => {
    const r = rig(true);
    const seen = () => (r.written() as { seen_after_reload?: string[] }).seen_after_reload;
    const press = (key: string) => r.call("press", { key });
    await r.look("c1");
    // Delete, Escape, Escape, reload, open again, Delete, Escape, Escape.
    await press("Enter");
    await press("Escape");
    await press("Escape");
    await r.call("reload");
    await r.call("snapshot");
    await press("Enter");
    await press("Escape");
    await press("Escape");
    await r.call("snapshot");
    await r.submit([entry("c1")], true);
    expect(seen()).toEqual([]);
    await r.call("reload");
    await r.call("snapshot");
    await r.submit([entry("c1")], true);
    expect(seen()).toEqual(["c1"]);
    await r.server.stop();
  });

  it("is offered by the sandbox's server only:a runner's has no `more` and writes no mark", async () => {
    const sandbox = rig(true);
    const runner = rig(false);
    expect(await sandbox.schema()).toContain('"more"');
    expect(await runner.schema()).not.toContain('"more"');
    await runner.look("c1");
    expect(await runner.submit([entry("c1")], true)).not.toContain("saved");
    expect(runner.written()).toBeUndefined();
    expect(await runner.submit([entry("c1")])).toBe("answer accepted");
    expect(runner.written()!.partial).toBeUndefined();
    await sandbox.server.stop();
    await runner.server.stop();
  });
});

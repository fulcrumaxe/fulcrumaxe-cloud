import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { describe, expect, it } from "vitest";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { authorityFile } from "./authorityFile.js";
import { stricter } from "../../src/verifyBrowser/handBack.js";
import { BASE, FakeDriver, rig, type FakePage, type Rpc } from "./harness.js";
import { SPLIT_SHAPES } from "./planted.js";

/** D#6: a pass without the evidence the cloud will ask for is handed back to the tester. The server asks again; it never fills in evidence. */
const PAGES: Record<string, FakePage> = { "/": { text: "Runs\nCount: 3", elements: [{ name: "Clear", tag: "button" }] } };
const pass = (id: string, over: Record<string, unknown> = {}) => ({ id, result: "pass", steps: [{ did: "cleared the filters", dom_fact: "Count: 3" }], console_errors: 0, undo_checked: true, reloaded: true, ...over });
const envelope = (...journeys: unknown[]) => ({ envelope: { journeys } });
const written = (jobDir: string) => JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8")) as { journeys: Array<{ id: string; reloaded: boolean }>; reloads_seen?: Record<string, number>; writes_seen?: Record<string, number> };

async function looked(needsReload: readonly string[] | undefined) {
  const r = rig(PAGES, needsReload === undefined ? {} : { needsReload: new Set(needsReload) }, false);
  await r.call("begin_journey", { id: "c1" });
  await r.call("open", { path: "/" });
  await r.call("snapshot");
  return r;
}

describe("a pass that lacks evidence is handed back", () => {
  it("names the journey and what is missing, and takes the answer once the reload was made and read", async () => {
    const r = await looked(["c1"]);
    const back = await r.call("submit_answer", envelope(pass("c1")));
    expect(back.isError).toBe(true);
    expect(back.text).toContain("answer_handed_back");
    expect(back.text).toContain("c1: no reload after the last change");
    expect(back.text).toContain('"fail" is the right answer');
    await r.call("reload");
    await r.call("snapshot");
    expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 1 });
    await r.server.stop();
  });

  it("a reload with nothing read after it is not enough", async () => {
    const r = await looked(["c1"]);
    await r.call("reload");
    const back = await r.call("submit_answer", envelope(pass("c1")));
    expect(back.text).toContain("c1: no step quotes a page fact read after the reload");
    await r.call("snapshot");
    expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(false);
    await r.server.stop();
  });

  it("a reload made before the change is not enough", async () => {
    const r = await looked(["c1"]);
    await r.call("reload");
    r.driver()!.write();
    await r.call("snapshot");
    expect((await r.call("submit_answer", envelope(pass("c1")))).text).toContain("c1: no reload after the last change");
    await r.server.stop();
  });

  it("D#6: where points are saved, a browser-kept pass read after a later action is asked for again, and passes once read after a reload with nothing done since", async () => {
    const r = rig(PAGES, { needsReload: new Set(["c1"]), savesPoints: true }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("press", { key: "Enter" });
    await r.call("reload");
    await r.call("press", { key: "Escape" });
    await r.call("snapshot");
    const kept = envelope(pass("c1", { kept: "browser" }));
    expect((await r.call("submit_answer", kept)).text).toContain("c1: no step quotes a page fact read after the reload with nothing typed, chosen or keyed since it");
    await r.call("reload");
    await r.call("snapshot");
    expect((await r.call("submit_answer", kept)).isError).toBe(false);
    expect((written(r.jobDir) as unknown as { seen_after_reload: string[] }).seen_after_reload).toEqual(["c1"]);
    await r.server.stop();
  });

  it("D#6: where points are saved, a pass that changed nothing and ends on a key press is asked for one more reload and read", async () => {
    const r = rig(PAGES, { needsReload: new Set<string>(), savesPoints: true }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("press", { key: "Enter" });
    await r.call("reload");
    await r.call("press", { key: "Escape" });
    await r.call("snapshot");
    const none = envelope(pass("c1", { kept: "nothing" }));
    const back = (await r.call("submit_answer", none)).text;
    expect(back).toContain("c1: no step quotes a page fact read after a reload with nothing clicked or typed since");
    expect(back).toContain("For c1, which you say changed nothing, judge the result by what you read right after your action");
    // A point that says something is open again after a reload is not passed by the line above.
    expect(back).toContain('Where the journey itself says what is there after a reload, that must be on the page then; if it is not, the answer is "fail".');
    expect(back).not.toContain("only shows");
    await r.call("reload");
    await r.call("snapshot");
    expect((await r.call("submit_answer", none)).isError).toBe(false);
    expect((written(r.jobDir) as unknown as { seen_after_reload: string[] }).seen_after_reload).toEqual(["c1"]);
    await r.server.stop();
  });

  it("D#6: a pass that only looked is not asked for that read", async () => {
    const r = rig(PAGES, { needsReload: new Set<string>(), savesPoints: true }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    expect((await r.call("submit_answer", envelope(pass("c1", { kept: "nothing", reloaded: false })))).isError).toBe(false);
    await r.server.stop();
  });

  it("a view-only journey needs no reload unless the browser saw it write", async () => {
    const quiet = await looked([]);
    expect((await quiet.call("submit_answer", envelope(pass("c1", { reloaded: false })))).isError).toBe(false);
    await quiet.server.stop();
    const wrote = await looked([]);
    wrote.driver()!.write();
    await wrote.call("snapshot");
    expect((await wrote.call("submit_answer", envelope(pass("c1", { reloaded: false })))).text).toContain("c1: no reload after the last change");
    await wrote.server.stop();
  });

  it("asks for the undo check, and leaves fail and blocked alone", async () => {
    const r = await looked([]);
    expect((await r.call("submit_answer", envelope(pass("c1", { undo_checked: false })))).text).toContain("c1: the undo check");
    for (const result of ["fail"]) expect((await r.call("submit_answer", envelope(pass("c1", { result, reloaded: false, undo_checked: false })))).isError).toBe(false);
    await r.server.stop();
  });

  it("hands back twice, then keeps the answer exactly as the tester gave it", async () => {
    const r = await looked(["c1"]);
    expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(true);
    expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(true);
    expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 0 });
    expect(written(r.jobDir).journeys[0]).toMatchObject({ reloaded: true });
    expect((await r.call("submit_answer", envelope(pass("c1")))).text).toContain("already_submitted");
    await r.server.stop();
  });

  it("a handed-back answer is already written, and later calls only count against it", async () => {
    const r = await looked(["c1"]);
    await r.call("submit_answer", envelope(pass("c1", { reloaded: false })));
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 0 });
    r.driver()!.write();
    await r.call("snapshot");
    await r.call("reload");
    await r.call("snapshot");
    await r.server.stop();
    expect(written(r.jobDir)).toMatchObject({ journeys: [{ id: "c1", reloaded: false }], writes_seen: { c1: 1 }, reloads_seen: { c1: 0 } });
    expect(existsSync(path.join(r.jobDir, "answer.json.next"))).toBe(false);
  });

  it("a later submit that cannot be read leaves no pass standing", async () => {
    const r = await looked(["c1"]);
    await r.call("submit_answer", envelope(pass("c1")));
    await r.call("submit_answer", { envelope: "it failed" });
    expect(written(r.jobDir).journeys[0]).toMatchObject({ result: "blocked" });
    await r.server.stop();
  });

  /** Two journeys, each checked properly, then held because a third thing is missing: the undo check of c2. */
  async function twoHeld() {
    const r = rig(PAGES, { needsReload: new Set(["c1", "c2"]) }, false);
    for (const id of ["c1", "c2"]) {
      await r.call("begin_journey", { id });
      await r.call("open", { path: "/" });
      await r.call("snapshot");
      await r.call("reload");
      await r.call("snapshot");
    }
    expect((await r.call("submit_answer", envelope(pass("c1"), pass("c2", { undo_checked: false })))).text).toContain("answer_handed_back");
    return r;
  }
  const misquoted = pass("c1", { steps: [{ did: "cleared the filters", dom_fact: "Count: 4" }] });

  it.each([
    ["a JSON string with one bad quote keeps every held pass", { envelope: JSON.stringify({ journeys: [misquoted, pass("c2")] }) }, ["pass", "pass"]],
    ["a JSON string saying fail for one journey takes that pass back", { envelope: JSON.stringify({ journeys: [misquoted, pass("c2", { result: "fail" })] }) }, ["pass", "blocked"]],
    ["a string that does not parse takes every pass back", { envelope: "{ it failed" }, ["blocked", "blocked"]],
    ["a call with no envelope changes nothing", {}, ["pass", "pass"]],
  ])("after a hand-back, %s", async (_name, args, results) => {
    const r = await twoHeld();
    expect((await r.call("submit_answer", args)).isError).toBe(true);
    expect((written(r.jobDir).journeys as unknown as Array<{ result: string }>).map((j) => j.result)).toEqual(results);
    await r.server.stop();
  });

  it("merges the browser's facts only towards strictness", () => {
    const entry = (path: string, count: number) => ({ method: "GET", path, kind: "read" as const, why: "403" as const, count });
    const list = (...entries: ReturnType<typeof entry>[]) => ({ entries, more: false });
    const before = { journeys: [], writes_seen: { c1: 2 }, reloads_seen: { c1: 0, c2: 1 }, refusals: { journeys: { c1: list(entry("/a", 2)) }, outside: list() } };
    const after = { journeys: [], writes_seen: { c2: 1 }, reloads_seen: { c1: 3, c2: 2 }, refusals: { journeys: { c1: list(entry("/a", 1), entry("/b", 1)) }, outside: list() } };
    expect(stricter(before, after)).toMatchObject({ writes_seen: { c1: 2, c2: 1 }, reloads_seen: { c1: 0, c2: 1 }, refusals: { journeys: { c1: list(entry("/a", 2), entry("/b", 1)) } } });
    expect(stricter(before, after, new Set(["c2"]))).toMatchObject({ writes_seen: { c2: 1 }, reloads_seen: { c1: 3, c2: 1 } });
  });

  it("with the job's calls used up the answer is kept, not handed back", async () => {
    const r = await looked(["c1"]);
    let used = false;
    for (let i = 0; i < 700 && !used; i++) used = (await r.call("snapshot")).text.includes("call_budget_used");
    expect(used).toBe(true);
    expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(false);
    await r.server.stop();
  });

  it("without the list nothing is handed back, as before", async () => {
    const r = await looked(undefined);
    expect((await r.call("submit_answer", envelope(pass("c1", { undo_checked: false })))).isError).toBe(false);
    await r.server.stop();
  });
});

describe("what a second answer may not take back", () => {
  const list = (wrote: string[]) => ({ entries: [], more: false, saved: true as const, wrote });
  const refusals = (wrote: string[]) => ({ journeys: { c1: list(wrote) }, outside: { entries: [], more: false } });
  it("D#6: the writes of both answers stay, and so does every point the tester acted on", () => {
    const out = stricter({ journeys: [], refusals: refusals(["PUT /api/v1/context-rules"]), acted: ["c1"] }, { journeys: [], refusals: refusals(["POST /api/v1/discussions"]), acted: [] });
    expect(out.refusals!.journeys.c1).toMatchObject({ saved: true, wrote: ["PUT /api/v1/context-rules", "POST /api/v1/discussions"] });
    expect(out.acted).toEqual(["c1"]);
  });
});

describe("the sandbox entry reads the list our cloud wrote", () => {
  async function submit(list: string | undefined) {
    const jobDir = tempDir("vb-evidence-", tmpRoot());
    const input = new PassThrough();
    const output = new PassThrough();
    const server = startSandboxVerifyServer({
      argv: ["--base-url", BASE, "--job-dir", jobDir, "--storage-state", "/unused/state.json", ...(list === undefined ? [] : ["--reload", list])],
      input,
      output,
      redactShapes,
      splitShapes: SPLIT_SHAPES,
      playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false },
      executablePath: "/nonexistent/chrome",
      firewallCaFile: authorityFile(),
      openDriver: async (cfg) => new FakeDriver(PAGES, cfg),
    });
    const call = (name: string, args?: unknown) =>
      new Promise<boolean>((resolve) => {
        output.once("data", (chunk) => resolve((JSON.parse(String(chunk)) as Rpc).result.isError));
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    await call("begin_journey", { id: "c1" });
    await call("open", { path: "/" });
    await call("snapshot");
    const handedBack = await call("submit_answer", envelope(pass("c1")));
    await server.stop();
    return handedBack;
  }

  it("hands back with a good list", async () => {
    expect(await submit("c1")).toBe(true);
  }, 30_000);

  it.each([
    ["not given", undefined],
    ["empty, and the pass needs nothing else", ""],
    ["holding an id that is not one", "c1,../x"],
  ])("takes the answer as given when the list is %s", async (_name, list) => {
    expect(await submit(list)).toBe(false);
  }, 30_000);
});

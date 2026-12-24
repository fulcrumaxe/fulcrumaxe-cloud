import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { SANDBOX_ANSWER_SCHEMA } from "@fx/runner";
import { describe, expect, it } from "vitest";
import type { DriverConfig } from "../../src/verifyBrowser/driver.js";
import { ANSWER_SCHEMA, REFUSAL_ENTRIES_MAX, REFUSAL_JOURNEYS_MAX, REFUSAL_PATH_MAX, RefusalLog, type SeenRequest } from "../../src/verifyBrowser/refusals.js";
import { cleanRefusedPath, pageRedactor, startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { startVerifyBrowserServer } from "../../src/verifyBrowser/server.js";
import { tempDir } from "../helpers/tempTree.js";
import { authorityFile } from "./authorityFile.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { BASE, FakeDriver, type FakePage, type Rpc } from "./harness.js";
import { PLANTED_EMAIL, SPLIT_SHAPES } from "./planted.js";

/** D#6 P4c: what was refused during each journey, kept by the browser server and written into the answer. */
const req = (method: string, p: string, document = false): SeenRequest => ({ method: () => method, url: () => `${BASE}${p}`, isNavigationRequest: () => document });
const redact = pageRedactor(redactShapes);

describe("the record of refused requests", () => {
  it("charges an answer to the journey the request was sent in, and keeps no query", () => {
    const log = new RefusalLog(cleanRefusedPath(redact));
    const early = req("GET", "/early");
    log.sent(early, true);
    log.journey("c1");
    const click = req("POST", "/api/approve?token=abc");
    log.sent(click, true);
    log.journey("c2");
    log.answered(click, 403, true);
    log.answered(early, 401, true);
    const record = log.report();
    expect(record.journeys).toEqual({ c1: { entries: [{ method: "POST", path: "/api/approve", kind: "write", why: "403", count: 1 }], more: false }, c2: { entries: [], more: false } });
    expect(record.outside.entries).toEqual([{ method: "GET", path: "/early", kind: "read", why: "401", count: 1 }]);
  });

  it("keeps a write with no response as unknown, whether it failed or is still waiting, and not a read", () => {
    const log = new RefusalLog();
    log.journey("c1");
    const [lost, waiting, saved, read] = [req("PUT", "/a"), req("DELETE", "/b"), req("POST", "/c"), req("GET", "/d")];
    for (const r of [lost, waiting, saved, read]) log.sent(r, true);
    log.failed(lost);
    log.failed(read);
    log.answered(saved, 204, true);
    expect(log.report().journeys.c1!.entries.map((e) => `${e.method} ${e.path} ${e.why}`)).toEqual(["PUT /a no_response", "DELETE /b no_response"]);
    // Asking for the record does not add to it.
    expect(log.report().journeys.c1!.entries).toHaveLength(2);
  });

  it("charges what a page left open sends to the journey that loaded it too", () => {
    const log = new RefusalLog();
    log.journey("c1");
    log.newDocument();
    log.journey("c2");
    const late = req("POST", "/late");
    log.sent(late, true);
    log.answered(late, 403, true);
    log.newDocument();
    log.refused(req("GET", "/own"), "403", true);
    const paths = (id: string) => log.report().journeys[id]!.entries.map((e) => e.path);
    expect([paths("c1"), paths("c2")]).toEqual([["/late"], ["/late", "/own"]]);
  });

  it("lists a read with no response yet when the record is taken, and not one that was cancelled with its page", () => {
    const log = new RefusalLog();
    log.journey("c1");
    const [cancelled, dropped] = [req("GET", "/cancelled"), req("GET", "/dropped")];
    log.sent(cancelled, true);
    log.sent(dropped, true);
    log.failed(cancelled);
    log.newDocument();
    log.sent(req("GET", "/held"), true);
    expect(log.report().journeys.c1!.entries.map((e) => `${e.path} ${e.kind} ${e.why}`)).toEqual(["/held read no_response"]);
  });

  it("charges a late send to every journey that loaded or acted on the document, and no other", () => {
    const log = new RefusalLog();
    log.journey("a");
    log.newDocument();
    log.journey("b");
    log.acted();
    log.journey("looked");
    log.journey("c");
    log.acted();
    const late = req("POST", "/late");
    log.sent(late, true);
    log.answered(late, 403, true);
    const paths = Object.entries(log.report().journeys).map(([id, l]) => [id, l.entries.length]);
    expect(paths).toEqual([["a", 1], ["b", 1], ["looked", 0], ["c", 1]]);
  });

  it("keeps a load the driver makes to its own journey, and gives the document to the journeys its load was charged to", () => {
    const log = new RefusalLog();
    log.journey("a");
    log.acted();
    log.journey("b");
    log.opening(true);
    const open = req("GET", "/own", true);
    log.sent(open, true);
    log.opening(false);
    log.answered(open, 403, true);
    log.newDocument(open);
    log.refused(req("GET", "/after"), "403", true);
    const count = (id: string) => log.report().journeys[id]!.entries.length;
    expect([count("a"), count("b")]).toEqual([0, 2]);
  });

  it("gives a redirect hop the journeys of the request it came from", () => {
    const log = new RefusalLog();
    log.journey("a");
    const first = req("GET", "/slow", true);
    log.sent(first, true);
    log.journey("b");
    log.answered(first, 307, true);
    const hop: SeenRequest = { ...req("GET", "/denied", true), redirectedFrom: () => first };
    log.sent(hop, true);
    log.answered(hop, 403, true);
    const record = log.report().journeys;
    expect([record.a!.entries.map((e) => e.path), record.b!.entries]).toEqual([["/denied"], []]);
  });

  it("keeps no more journey lists than it can hold, and marks the overflow", () => {
    const log = new RefusalLog();
    for (let i = 0; i <= REFUSAL_JOURNEYS_MAX; i += 1) log.journey(`j${i}`);
    const record = log.report();
    expect([Object.keys(record.journeys).length, record.outside.more]).toEqual([REFUSAL_JOURNEYS_MAX, true]);
  });

  it("counts a page load with no response as unknown, and not one the driver dropped itself", () => {
    const log = new RefusalLog();
    log.journey("c1");
    const [lost, dropped] = [req("GET", "/page", true), req("GET", "/file", true)];
    log.sent(lost, true);
    log.sent(dropped, true);
    log.dropping(`${BASE}/file`);
    log.failed(lost);
    log.failed(dropped);
    expect(log.report().journeys.c1!.entries.map((e) => `${e.path} ${e.kind} ${e.why}`)).toEqual(["/page document no_response"]);
  });

  it("bounds the entries and says more, counts repeats in one, and filters what the page chose", () => {
    const log = new RefusalLog(cleanRefusedPath(redact));
    log.journey("c1");
    for (let i = 0; i < 3; i += 1) log.refused(req("GET", "/same"), "403", true);
    for (let i = 1; i < REFUSAL_ENTRIES_MAX; i += 1) log.refused(req("GET", `/p${i}`), "403", true);
    expect(log.report().journeys.c1).toMatchObject({ more: false });
    log.refused(req("GET", "/one-more"), "403", true);
    const list = log.report().journeys.c1!;
    expect([list.entries.length, list.more, list.entries[0]!.count]).toEqual([REFUSAL_ENTRIES_MAX, true, 3]);

    log.journey("c2");
    log.refused(req("GET", `/u/${encodeURIComponent(PLANTED_EMAIL)}`), "403", true);
    log.refused(req("GET", `/${"a".repeat(REFUSAL_PATH_MAX)}`), "403", true);
    log.refused(req("JANE", "/x"), "403", true);
    log.refused(req("GET", "/api/plans"), "rule", false);
    expect(log.report().journeys.c2!.entries.map((e) => [e.method, e.path, e.kind])).toEqual([["GET", "/redacted-address", "read"], ["GET", "(long or unreadable path)", "read"], ["OTHER", "/x", "write"], ["GET", "(other origin)", "read"]]);
  });
});

const PAGES: Record<string, FakePage> = { "/items": { text: "Status Ready", elements: [] } };
const ENVELOPE = { journeys: [{ id: "c1", result: "pass", steps: [{ did: "looked", dom_fact: "Status Ready" }], console_errors: 0, undo_checked: true, reloaded: false }] };

async function answered(sandbox: boolean, extra: Record<string, unknown> = {}) {
  const jobDir = tempDir("vb-refused-", tmpRoot());
  const input = new PassThrough();
  const output = new PassThrough();
  let config: DriverConfig | undefined;
  const openDriver = async (cfg: DriverConfig) => ((config = cfg), new FakeDriver(PAGES, cfg));
  const server = sandbox
    ? startSandboxVerifyServer({ argv: ["--base-url", BASE, "--job-dir", jobDir, "--storage-state", "/unused"], input, output, redactShapes, splitShapes: SPLIT_SHAPES, playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false }, executablePath: "/nonexistent", firewallCaFile: authorityFile(), openDriver })
    : startVerifyBrowserServer({ baseUrl: BASE, jobDir, input, output, hostEnv: {}, executablePath: "/nonexistent", openDriver });
  const waiting: Array<(m: Rpc) => void> = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) waiting.shift()!(JSON.parse(line) as Rpc);
  });
  const call = (name: string, args?: unknown) =>
    new Promise<string>((resolve) => {
      waiting.push((r) => resolve(r.result.content[0]!.text));
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
    });
  await call("begin_journey", { id: "c1" });
  await call("open", { path: "/items" });
  await call("snapshot");
  config!.refusals?.refused(req("POST", "/api/approve"), "403", true);
  const reply = await call("submit_answer", { envelope: { ...ENVELOPE, ...extra } });
  await server.stop();
  return { reply, config: config!, written: reply === "answer accepted" ? (JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8")) as Record<string, unknown>) : undefined };
}

describe("the sandbox's answer file", () => {
  it("carries the schema and the record, and neither can be the model's", async () => {
    expect(ANSWER_SCHEMA).toBe(SANDBOX_ANSWER_SCHEMA);
    const { written } = await answered(true);
    expect(written).toMatchObject({ schema: ANSWER_SCHEMA, refusals: { journeys: { c1: { entries: [{ method: "POST", path: "/api/approve", why: "403" }], more: false } } } });
  });

  it("refuses an answer in which the model writes either key itself", async () => {
    for (const extra of [{ schema: 1 }, { refusals: { journeys: {}, outside: { entries: [], more: false } } }]) {
      expect((await answered(true, extra)).reply).toContain("answer_rejected");
    }
  });

  it("a runner's answer is as it was, and its browser is told nothing", async () => {
    const { written, config } = await answered(false);
    expect(config.refusals).toBeUndefined();
    expect(Object.keys(written!)).not.toContain("refusals");
    expect(Object.keys(written!)).not.toContain("schema");
  });
});

describe("D#6: which journey saved", () => {
  const request = (url: string) => ({ method: () => "POST", url: () => url, isNavigationRequest: () => false });

  it("marks only the journey the write was sent in, and only when it was answered 2xx", () => {
    const log = new RefusalLog();
    log.journey("c1");
    log.acted();
    log.journey("c2");
    const write = request("https://app.example.test/api/v1/discussions");
    log.sent(write, true);
    log.answered(write, 201, true);
    expect(log.report().journeys.c2).not.toHaveProperty("saved");
    log.wrote(write);
    expect(log.report().journeys).toMatchObject({ c2: { saved: true } });
    // Charged with the journey that acted on the document, as a refusal would be, but it is not that journey's own write.
    expect(log.report().journeys.c1).not.toHaveProperty("saved");
  });

  it("records the method and path of each write answered 2xx, once each, with nothing of the query and with a secret taken out of the path", () => {
    const log = new RefusalLog(cleanRefusedPath(redact));
    log.journey("c1");
    for (const url of ["/api/v1/discussions/d1/comments?token=abc", "/api/v1/discussions/d1/comments", `/api/v1/keys/${PLANTED_EMAIL}`]) {
      const write = request(`https://app.example.test${url}`);
      log.sent(write, true);
      log.answered(write, 201, true);
      log.wrote(write);
    }
    expect(log.report().journeys.c1!.wrote).toEqual(["POST /api/v1/discussions/d1/comments", "POST /redacted-address"]);
  });
});

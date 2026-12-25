import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { redactShapes } from "@fulcrumaxe/runner-protocol";
import { sandboxAnswerEnvelope } from "@fx/runner";
import { describe, expect, it } from "vitest";
import { sandboxVerdict } from "../../../pipeline/src/verify/sandboxVerdict.js";
import { startSandboxVerifyServer } from "../../src/verifyBrowser/sandbox.js";
import { tempDir } from "../helpers/tempTree.js";
import { tmpRoot } from "../helpers/tmpRoot.js";
import { authorityFile } from "./authorityFile.js";
import { BASE, FakeDriver, type FakePage, type Rpc } from "./harness.js";
import { SPLIT_SHAPES } from "./planted.js";

/** D#6: the browser server's own answer, from the calls a tester made, through the cloud's real verdict: a point that only backs out needs the read after the last action. */
const TEXT = "Press Delete on a row, press Escape: the row is back and the dialog stays open. Press Escape again: the dialog closes.";
const PAGES: Record<string, FakePage> = { "/": { text: "My wallpapers Sea Delete", elements: [{ name: "My wallpapers", tag: "button" }, { name: "Delete", tag: "button" }] } };

/** Only looks: with `looked` given, no click or key at all, just these calls after the page is opened. */
async function run(more: readonly string[] = [], text = TEXT, looked?: readonly string[]) {
  const jobDir = tempDir("vb-last-", tmpRoot());
  const input = new PassThrough();
  const output = new PassThrough();
  const openDriver = async () => Object.assign(new FakeDriver(PAGES), { login: "octo" });
  const server = startSandboxVerifyServer({
    argv: ["--base-url", BASE, "--job-dir", jobDir, "--storage-state", "/unused"], input, output, redactShapes, splitShapes: SPLIT_SHAPES,
    playwright: { load: async () => Promise.reject(new Error("unused")), available: () => false }, executablePath: "/nonexistent", firewallCaFile: authorityFile(), openDriver,
  });
  const waiting: Array<(m: Rpc) => void> = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) waiting.shift()!(JSON.parse(line) as Rpc);
  });
  const call = (name: string, args?: unknown) =>
    new Promise<Rpc>((resolve) => {
      waiting.push(resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
    });
  const read = () => call("snapshot");
  const click = async (ref: string) => {
    await read();
    await call("click", { ref });
  };
  const escape = () => call("press", { key: "Escape" });
  /** Open the dialog, Delete on a row, Escape (the row is back), Escape (the dialog closes). */
  const backOut = async () => {
    await click("e1");
    await click("e2");
    await escape();
    await read();
    await escape();
  };
  await call("begin_journey", { id: "c5" });
  await call("open", { path: "/" });
  if (looked !== undefined) {
    for (const name of looked) await call(name);
  } else {
    await backOut();
    await call("reload");
    await read();
    await backOut();
    await read();
  }
  for (const name of more) await call(name);
  const sent = await call("submit_answer", {
    envelope: { journeys: [{ id: "c5", result: "pass", kept: "nothing", steps: [{ did: "backed out both times", dom_fact: "My wallpapers Sea Delete" }], console_errors: 0, undo_checked: true, reloaded: true, ...(looked === undefined ? {} : { judged_without_acting: true }) }] },
  });
  expect(sent.result.isError).toBeFalsy();
  const answer = JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8")) as Record<string, unknown>;
  await server.stop();
  const origin = new URL(BASE).origin;
  const stored = sandboxAnswerEnvelope("run-1", { ok: true, origin, answer });
  const out = sandboxVerdict([{ id: "c5", source: "criterion", text, change: "none" }], stored, { runId: "run-1", origin: `${origin}/`, testAccountLabel: "octo", saves: true }).input;
  return { status: out.status, held: out.result![0]!.held_by };
}

describe("D#6: the read after the last action, from the browser server to the verdict", () => {
  it("a tester that ends on Escape is held for the missing read", async () => {
    expect(await run()).toEqual({ status: "unverified", held: "not_read_after_last" });
  });

  it("the same steps with one more reload and read pass", async () => {
    expect(await run(["reload", "snapshot"])).toMatchObject({ status: "verified" });
  });

  const LISTED = "Reload the page: my wallpapers are listed.";

  it("a tester that only reloads and reads passes a point about what a reload shows", async () => {
    expect(await run([], LISTED, ["snapshot", "reload", "snapshot"])).toMatchObject({ status: "verified" });
  });

  it("is held where it read before the reload and not after it", async () => {
    expect(await run([], LISTED, ["snapshot"])).toEqual({ status: "unverified", held: "reload_not_read" });
  });
});

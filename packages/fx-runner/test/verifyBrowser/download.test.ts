import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson, DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS, DEPLOY_VERIFIER_ROLE, deployVerifierToolsFor, RESEARCHER_ROLE, sha256Text } from "@fulcrumaxe/runner-protocol";
import { dispositionFilename, isDownloadResponse, proofFromHeaders, proofLine, proofValues } from "../../src/verifyBrowser/download.js";
import { roleToolsDigest, roleToolsFor } from "../../src/job/roleTools.js";
import { rig, type FakePage } from "./harness.js";

// Bug 175 (D#587): the pure header reading, the server wiring around the driver, and the grants.
const h = (name: string, value: string) => ({ name, value });

describe("proofFromHeaders", () => {
  it("keeps the status, the media type without parameters, the base file name and a plain length", () => {
    expect(proofFromHeaders(200, [h("Content-Type", "Text/CSV; charset=utf-8"), h("Content-Disposition", 'attachment; filename="runs-2026-12-01.csv"'), h("Content-Length", "4096")])).toEqual({
      status: 200,
      contentType: "text/csv",
      filename: "runs-2026-12-01.csv",
      bytes: 4096,
    });
  });
  it("leaves the length out when the header does not give a plain number, and the type empty when it is not a media type", () => {
    const p = proofFromHeaders(200, [h("content-type", "not a type\r\nx: y"), h("content-length", "12abc")]);
    expect(p).toEqual({ status: 200, contentType: "", filename: "" });
    expect("bytes" in p).toBe(false);
  });
  it("cuts a file name to a base name of a short alphabet: no path, no control character, no leading dot, at most 100 characters", () => {
    expect(dispositionFilename('attachment; filename="../../etc/passwd"')).toBe("passwd");
    expect(dispositionFilename('attachment; filename="C:\\Users\\me\\runs.csv"')).toBe("runs.csv");
    expect(dispositionFilename("attachment; filename=\"a\u0000b\nc<script>.csv\"")).toBe("abcscript.csv");
    expect(dispositionFilename('attachment; filename=".hidden.csv"')).toBe("hidden.csv");
    expect(dispositionFilename(`attachment; filename="${"a".repeat(300)}.csv"`)).toHaveLength(100);
    expect(dispositionFilename("attachment; filename*=UTF-8''runs%202026-12-01.csv")).toBe("runs 2026-12-01.csv");
    expect(dispositionFilename("attachment; filename*=UTF-8''%E0%A4%A")).toBe("E0A4A");
    expect(dispositionFilename(undefined)).toBe("");
    expect(dispositionFilename("attachment")).toBe("");
  });
  it("knows a download response by its disposition alone, never by its body", () => {
    expect(isDownloadResponse([h("Content-Disposition", "attachment; filename=a.csv")])).toBe(true);
    expect(isDownloadResponse([h("content-disposition", "ATTACHMENT")])).toBe(true);
    expect(isDownloadResponse([h("content-disposition", "inline; filename=a.csv")])).toBe(true);
    expect(isDownloadResponse([h("content-disposition", "inline")])).toBe(false);
    expect(isDownloadResponse([h("content-type", "text/csv")])).toBe(false);
  });
  it("shows its values and its labelled line", () => {
    const p = proofFromHeaders(200, [h("content-type", "text/csv"), h("content-disposition", "attachment; filename=a.csv"), h("content-length", "10")]);
    expect(proofValues(p)).toBe("200 text/csv a.csv 10 bytes");
    expect(proofLine(p)).toBe("status: 200; content-type: text/csv; filename: a.csv; length: 10 bytes");
    expect(proofLine({ status: 500, contentType: "", filename: "" })).toBe("status: 500; content-type: none; filename: none");
  });
});

const PAGES: Record<string, FakePage> = {
  "/": {
    text: "Runs\nDownload this list (up to 10,000 rows)",
    elements: [
      { name: "Download this list (up to 10,000 rows)", tag: "a", download: true, proof: { status: 200, contentType: "text/csv", filename: "runs-all-all-2026-12-01-to-2026-12-15.csv", bytes: 2048 } },
      { name: "Export broken", tag: "button", proof: { status: 500, contentType: "application/json", filename: "" } },
      { name: "Plain button", tag: "button" },
      { name: "Pick", tag: "input", type: "file" },
    ],
  },
};
const answer = (dom_fact: string, number?: number) => ({ journeys: [{ id: "c15", result: "pass", steps: [{ did: "pressed Download this list", dom_fact, ...(number === undefined ? {} : { number }) }], console_errors: 0, undo_checked: true, reloaded: false }] });

describe("the download_check tool of the server", () => {
  it("clicks by ref, reports the labelled headers, and lets the answer quote the values (and only the values)", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c15" });
    await r.call("open", { path: "/" });
    const snap = await r.call("snapshot");
    const ref = /\[?(e1)\]?/.exec(snap.text)![1]!;
    const out = await r.call("download_check", { ref });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("status: 200; content-type: text/csv; filename: runs-all-all-2026-12-01-to-2026-12-15.csv; length: 2048 bytes");
    expect(r.driver()!.calls).toContain("download_check e1");
    // The values were handed over by the app's headers: they may be quoted, as a fact and as a number.
    expect((await r.call("submit_answer", { envelope: answer("text/csv", 200) })).isError).toBe(false);
    await r.server.stop();
  });
  it("does not let the answer quote the tool's own labels, or a status it never reported", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c15" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await r.call("download_check", { ref: "e1" });
    expect((await r.call("submit_answer", { envelope: answer("content-type: application/pdf") })).isError).toBe(true);
    expect((await r.call("submit_answer", { envelope: answer("status") })).isError).toBe(true);
    expect((await r.call("submit_answer", { envelope: answer("text/csv", 404) })).isError).toBe(true);
    await r.server.stop();
  });
  it("is journey-scoped: a proof from another journey cannot be quoted", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c15" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await r.call("download_check", { ref: "e1" });
    await r.call("begin_journey", { id: "c16" });
    const other = { journeys: [{ id: "c16", result: "pass", steps: [{ did: "x", dom_fact: "text/csv" }], console_errors: 0, undo_checked: true, reloaded: false }] };
    expect((await r.call("submit_answer", { envelope: other })).isError).toBe(true);
    await r.server.stop();
  });
  it("reports an error status as it is, answers a control that downloads nothing with a closed code, and refuses a file picker and a stale ref", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c15" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    expect((await r.call("download_check", { ref: "e2" })).text).toContain("status: 500; content-type: application/json; filename: none");
    expect((await r.call("download_check", { ref: "e3" })).text).toContain("error: no_download_seen");
    expect((await r.call("download_check", { ref: "e4" })).text).toContain("error: refused_element");
    expect((await r.call("download_check", { ref: "e9" })).text).toContain("error: stale_ref");
    await r.server.stop();
  });
  it("takes a ref and nothing else: no address, selector or file name argument", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c15" });
    for (const args of [{}, { ref: "e1", url: "https://evil.example/x" }, { ref: "e1", path: "/x" }, { ref: "../x" }, { ref: 1 }]) expect((await r.call("download_check", args)).text).toContain("error: ");
    await r.server.stop();
  });
  it("needs a journey first, like every browser tool", async () => {
    const r = rig(PAGES, {}, false);
    expect((await r.call("download_check", { ref: "e1" })).text).toContain("no_journey");
    await r.server.stop();
  });
});

describe("what a runner grants for the tool", () => {
  const tool = DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS[0]!;
  it("is one read-only tool, named fxverify download_check", () => {
    expect(DEPLOY_VERIFIER_PLAYWRIGHT_EXTRA_TOOLS).toEqual(["mcp__fxverify__download_check"]);
  });
  it("is granted to a playwright deploy verifier job only, and is not in the signed list", () => {
    expect(roleToolsFor(DEPLOY_VERIFIER_ROLE, "playwright_runner")).toContain(tool);
    expect(roleToolsFor(DEPLOY_VERIFIER_ROLE, "chrome_runner")).not.toContain(tool);
    expect(roleToolsFor(RESEARCHER_ROLE)).not.toContain(tool);
    expect(deployVerifierToolsFor("playwright_runner")).not.toContain(tool);
  });
  it("leaves the signed digest where it was: an older runner and a newer cloud still agree on the tool table", () => {
    const signed = [...deployVerifierToolsFor("playwright_runner")];
    // The digest the cloud signs is of the signed list alone; the runner's grant of the extra tool does not enter it.
    expect(roleToolsDigest(DEPLOY_VERIFIER_ROLE, "playwright_runner")).toBe(sha256Text(canonicalJson([...signed].sort())));
    expect(signed).toHaveLength(15);
    expect(signed.filter((t) => t.startsWith("mcp__fxverify__"))).toHaveLength(12);
  });
});

describe("the driver's download path", () => {
  const src = readFileSync(path.join(import.meta.dirname, "..", "..", "src", "verifyBrowser", "driver.ts"), "utf8");
  it("keeps the browser from saving any file and never asks for a response body", () => {
    expect(src).toContain("acceptDownloads: false");
    expect(src).not.toMatch(/getResponseBody|takeResponseBodyAsStream|Fetch\.fulfillRequest|\.body\(\)|saveAs|\.path\(\)/);
  });
  it("records only a response of the base origin", () => {
    expect(src).toMatch(/capture !== undefined[^\n]*isAllowedUrl\(e\.request\.url, cfg\.base\)/);
  });
  it("fails the file response instead of continuing it", () => {
    expect(src).toMatch(/capture\.file = proofFromHeaders[\s\S]{0,200}Fetch\.failRequest/);
  });
});

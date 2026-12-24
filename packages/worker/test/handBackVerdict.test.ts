import { readFileSync } from "node:fs";
import path from "node:path";
import { isEvidencedPass } from "@fx/core/src/verify/rows.js";
import { describe, expect, it } from "vitest";
import { rig, type FakePage } from "../../fx-runner/test/verifyBrowser/harness.js";

/**
 * D#6: what the cloud's own rule makes of the file the sandbox's browser server wrote around a hand-back. A handed-back pass must never become easier to accept by what happens
 * later, and a pass the tester really checked afterwards must count.
 */
const PAGES: Record<string, FakePage> = { "/": { text: "Runs\nCount: 3", elements: [{ name: "Clear", tag: "button" }] } };
const pass = (id: string, over: Record<string, unknown> = {}) => ({ id, result: "pass", steps: [{ did: "cleared the filters", dom_fact: "Count: 3" }], console_errors: 0, undo_checked: true, reloaded: true, ...over });
const envelope = (...journeys: unknown[]) => ({ envelope: { journeys } });
const written = (jobDir: string) => JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8")) as { journeys: Array<{ id: string }>; reloads_seen?: Record<string, number>; writes_seen?: Record<string, number> };

async function looked(needsReload: readonly string[]) {
  const r = rig(PAGES, { needsReload: new Set(needsReload) }, false);
  await r.call("begin_journey", { id: "c1" });
  await r.call("open", { path: "/" });
  await r.call("snapshot");
  return r;
}

describe("the cloud's rule on an answer that was handed back", () => {
  /** What the cloud would make of the stored journey. */
  const evidenced = (jobDir: string, persistence?: "view_only") => {
    const answer = written(jobDir);
    const c1 = answer.journeys[0]!;
    return isEvidencedPass({ ...c1, writes_seen: answer.writes_seen?.c1, reloads_seen: answer.reloads_seen?.c1 } as never, persistence);
  };

  it("a reload made after the hand-back is not added to the old pass", async () => {
    const r = await looked(["c1"]);
    r.driver()!.write();
    await r.call("snapshot");
    await r.call("submit_answer", envelope(pass("c1")));
    await r.call("reload");
    await r.call("snapshot");
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 0 });
    expect(evidenced(r.jobDir)).toBe(false);
    await r.server.stop();
  });

  it("a write seen before the hand-back is never dropped, so a view-only pass stays unproven", async () => {
    const r = await looked([]);
    r.driver()!.write();
    await r.call("snapshot");
    await r.call("submit_answer", envelope(pass("c1", { reloaded: false })));
    // Socket traffic makes the journey's count unknown from here on.
    r.driver()!.act = { ...r.driver()!.act, socketEvents: 1 };
    await r.call("snapshot");
    await r.call("snapshot");
    expect(written(r.jobDir).writes_seen).toEqual({ c1: 1 });
    expect(evidenced(r.jobDir, "view_only")).toBe(false);
    await r.server.stop();
  });

  it("an honest fail that grounding refuses leaves no pass standing", async () => {
    const r = await looked(["c1"]);
    await r.call("reload");
    await r.call("submit_answer", envelope(pass("c1")));
    await r.call("snapshot");
    const fail = pass("c1", { result: "fail", steps: [{ did: "reloaded", dom_fact: "a sign-in page that was never read" }] });
    expect((await r.call("submit_answer", envelope(fail))).text).toContain("answer_rejected");
    expect(written(r.jobDir).journeys[0]).toMatchObject({ result: "blocked", steps: [], undo_checked: false });
    expect(evidenced(r.jobDir)).toBe(false);
    await r.server.stop();
  });

  it("a pass still lacking evidence gains no reload by being submitted again, up to the last time", async () => {
    const r = await looked(["c1"]);
    await r.call("submit_answer", envelope(pass("c1")));
    // The reload is made and nothing is read after it.
    await r.call("reload");
    for (const handedBack of [true, false]) {
      expect((await r.call("submit_answer", envelope(pass("c1")))).isError).toBe(handedBack);
      expect(written(r.jobDir).reloads_seen).toEqual({ c1: 0 });
      expect(evidenced(r.jobDir)).toBe(false);
    }
    await r.server.stop();
  });

  // The good path this exists for. Before the new answer, the held one has no reload; the new answer carries the fresh counts and is not merged with it.
  it.each([
    ["after the first hand-back", ["submit"]],
    ["after the second, when nothing had been done", ["submit", "submit"]],
    ["after the second, when the reload was made and not yet read", ["submit", "reload", "submit"]],
  ])("a real check, with a new answer quoting what was read after the reload, is evidenced %s", async (_name, before) => {
    const pages: Record<string, FakePage> = { "/": { text: "Runs\nCount: 3", elements: [] } };
    const r = rig(pages, { needsReload: new Set(["c1"]) }, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    for (const step of before) {
      if (step === "reload") await r.call("reload");
      else expect((await r.call("submit_answer", envelope(pass("c1", { reloaded: false })))).text).toContain("answer_handed_back");
    }
    expect(evidenced(r.jobDir)).toBe(false);
    pages["/"] = { text: "Runs\nCount: 12", elements: [] };
    await r.call("reload");
    await r.call("snapshot");
    const fresh = pass("c1", { steps: [{ did: "reloaded and looked again", dom_fact: "Count: 12" }] });
    expect((await r.call("submit_answer", envelope(fresh))).text).toContain("answer accepted");
    expect(written(r.jobDir).reloads_seen!.c1).toBeGreaterThan(0);
    expect(evidenced(r.jobDir)).toBe(true);
    await r.server.stop();
  });
});

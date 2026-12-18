import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { groundAnswer } from "../../src/verifyBrowser/ground.js";
import { sameAddress } from "../../src/verifyBrowser/driver.js";
import { rig, type FakePage } from "./harness.js";

// Bug 177 (D#587): the server writes the reloads its driver performed, per begun journey, into the answer; the model never can.
const PAGES: Record<string, FakePage> = { "/": { text: "Runs\nCount: 3", elements: [{ name: "Save", tag: "button" }] }, "/other": { text: "Other\nCount: 3", elements: [] } };
const answer = (ids: string[], extra: Record<string, unknown> = {}) => ({
  journeys: ids.map((id) => ({ id, result: "pass", steps: [{ did: "read", dom_fact: "Count: 3" }], console_errors: 0, undo_checked: true, reloaded: true })),
  ...extra,
});
const written = (jobDir: string): { reloads_seen?: Record<string, number> } => JSON.parse(readFileSync(path.join(jobDir, "answer.json"), "utf8"));

describe("the verify server records the reloads of each journey", () => {
  it("counts the reload tool and a same-URL open under the journey that was current, and 0 for the others", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await r.call("reload");
    await r.call("open", { path: "/" });
    await r.call("begin_journey", { id: "c2" });
    await r.call("open", { path: "/other" });
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c3" });
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1", "c2", "c3"]) })).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 2, c2: 0, c3: 0 });
    await r.server.stop();
  });

  it("a claimed reload with none performed is written as 0: the claim is not turned into a count", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1"]) })).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 0 });
    await r.server.stop();
  });

  it("names only the journeys it saw begun", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("reload");
    await r.call("snapshot");
    const mixed = answer(["c1"]);
    mixed.journeys.push({ id: "c2", result: "blocked", steps: [], console_errors: 0, undo_checked: false, reloaded: false } as never);
    expect((await r.call("submit_answer", { envelope: mixed })).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 1 });
    await r.server.stop();
  });

  it("refuses an answer in which the model wrote its own reloads_seen", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    const out = await r.call("submit_answer", { envelope: answer(["c1"], { reloads_seen: { c1: 5 } }) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("reloads_seen_not_allowed");
    await r.server.stop();
  });
});

describe("a reload only counts when it came after the journey's last write", () => {
  const run = async (script: (r: ReturnType<typeof rig>, d: NonNullable<ReturnType<ReturnType<typeof rig>["driver"]>>) => Promise<void>) => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await script(r, r.driver()!);
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1"]) })).isError).toBe(false);
    const out = written(r.jobDir).reloads_seen;
    await r.server.stop();
    return out;
  };
  it("reload then write gives 0", async () => {
    expect(await run(async (r, d) => {
      await r.call("reload");
      d.write();
      await r.call("snapshot");
    })).toEqual({ c1: 0 });
  });
  it("write then reload gives 1", async () => {
    expect(await run(async (r, d) => {
      d.write();
      await r.call("snapshot");
      await r.call("reload");
    })).toEqual({ c1: 1 });
  });
  it("write, reload, write gives 0", async () => {
    expect(await run(async (r, d) => {
      d.write();
      await r.call("snapshot");
      await r.call("reload");
      d.write();
      await r.call("snapshot");
    })).toEqual({ c1: 0 });
  });
  it("a write that fired late, after the previous call, is placed before the next call's reload", async () => {
    expect(await run(async (r, d) => {
      await r.call("snapshot");
      d.write();
      await r.call("reload");
    })).toEqual({ c1: 1 });
  });
  it("a re-begun journey: reloads of the earlier visit do not carry over past a new write", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await r.call("reload");
    await r.call("begin_journey", { id: "c2" });
    await r.call("snapshot");
    await r.call("begin_journey", { id: "c1" });
    r.driver()!.write();
    await r.call("snapshot");
    expect((await r.call("submit_answer", { envelope: answer(["c1", "c2"]) })).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 0, c2: 0 });
    await r.server.stop();
  });
  it("a re-begun journey that reloads after its new write keeps only those", async () => {
    const r = rig(PAGES, {}, false);
    await r.call("begin_journey", { id: "c1" });
    await r.call("open", { path: "/" });
    await r.call("snapshot");
    await r.call("reload");
    await r.call("begin_journey", { id: "c2" });
    await r.call("begin_journey", { id: "c1" });
    r.driver()!.write();
    await r.call("snapshot");
    await r.call("reload");
    expect((await r.call("submit_answer", { envelope: answer(["c1"]) })).isError).toBe(false);
    expect(written(r.jobDir).reloads_seen).toEqual({ c1: 1 });
    await r.server.stop();
  });
});

describe("groundAnswer and reloads_seen", () => {
  const trace = { sawFact: () => true, sawNumber: () => true };
  it("accepts the server's key only for the reader of the finished file, and checks its shape", () => {
    const ok = answer(["c1"], { reloads_seen: { c1: 2 } });
    expect(groundAnswer(ok, trace)).toMatchObject({ ok: false, reason: "reloads_seen_not_allowed" });
    expect(groundAnswer(ok, trace, { signedInAs: true })).toMatchObject({ ok: true });
    for (const bad of [{ c1: -1 }, { c1: 1.5 }, { c1: "1" }, { C1: 1 }, { c1: 1e10 }, [1], "x", null]) {
      expect(groundAnswer(answer(["c1"], { reloads_seen: bad }), trace, { signedInAs: true })).toMatchObject({ ok: false });
    }
  });
});

describe("sameAddress", () => {
  it("is the same page when only the fragment differs, and not otherwise", () => {
    expect(sameAddress("http://a.test/x?q=1", "http://a.test/x?q=1")).toBe(true);
    expect(sameAddress("http://a.test/x#top", "http://a.test/x")).toBe(true);
    expect(sameAddress("http://a.test/x?q=2", "http://a.test/x?q=1")).toBe(false);
    expect(sameAddress("http://a.test/y", "http://a.test/x")).toBe(false);
    expect(sameAddress("http://a.test/x", "about:blank")).toBe(false);
    expect(sameAddress("not a url", "http://a.test/x")).toBe(false);
  });
});

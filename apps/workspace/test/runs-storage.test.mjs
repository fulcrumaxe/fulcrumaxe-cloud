// apps/workspace/test/runs-storage.test.mjs
//
// D#37 WS-F2a: the Runs app's data side against a fake get(). The bodies are the
// repo's contract fixtures or small synthetic pages.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLive } from "../shell/core/cloud-live.js";
import { EVENT_CAP, LIST_LIMIT, STATUS_OPTIONS, coalesce, exportRunsUrl, formatUsd, isLiveStatus, isTruncated, isUuid, loadRun, loadRunDetail, loadRunEvent, loadRunEvents, loadRunsPage, loadFilters, saveFilters, matchesFilters, mergeFirstPage, upsertRow, watchAccount } from "../apps/runs/runs-storage.js";

const V1 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "api", "fixtures", "v1");
const fx = (...p) => JSON.parse(readFileSync(join(V1, ...p), "utf8"));
const LIST = fx("listRuns", "200-page.json");
const RUN = fx("getRun", "200-running.json");
const EVENTS = fx("listRunEvents", "200-page.json");
const ID = RUN.id;

/** A fake get(): logs every call; `reply(url)` returns the body or throws. */
function fakeGet(reply) {
  const calls = [];
  const get = async (method, url) => {
    calls.push(`${method} ${url}`);
    return structuredClone(reply(url));
  };
  get.calls = calls;
  return get;
}

/** n synthetic events in pages of at most `limit`, with a cursor that is always resumable, as the real API's is. */
const source = (n) => (url) => {
  const limit = Number(/limit=(\d+)/.exec(url)[1]);
  const after = /cursor=(\d+)/.exec(url);
  const from = after ? Number(after[1]) : 0;
  const data = Array.from({ length: Math.max(0, Math.min(limit, n - from)) }, (_, i) => ({ seq: from + i + 1, kind: "checkpoint", at: "2026-09-18T12:00:00.000Z", payload: {} }));
  return { data, next_cursor: String(from + data.length) };
};

describe("loadFilters / saveFilters", () => {
  const ROLE_OPTIONS = ["executor", "code-reviewer", "product-owner"];

  it("loadFilters with no stored value returns all four fields as empty", () => {
    const get = () => null;
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "", from: "", to: "" });
  });

  it("loadFilters with a non-string stored value returns all four fields as empty", () => {
    const get = () => 123;
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "", from: "", to: "" });
  });

  it("loadFilters with malformed JSON returns all four fields as empty", () => {
    const get = () => "{not json}";
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "", from: "", to: "" });
  });

  it("loadFilters with non-object JSON returns all four fields as empty", () => {
    const get = () => JSON.stringify([1, 2, 3]);
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "", from: "", to: "" });
  });

  it("loadFilters validates role against ROLE_OPTIONS and returns role: empty when not offered", () => {
    const get = () => JSON.stringify({ role: "a-role-no-longer-offered", status: "failed" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "failed", from: "", to: "" });
  });

  it("loadFilters validates status against STATUS_OPTIONS and returns status: empty when not offered", () => {
    const get = () => JSON.stringify({ role: "executor", status: "not-a-status" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "executor", status: "", from: "", to: "" });
  });

  it("loadFilters validates from and to as plain YYYY-MM-DD strings", () => {
    const get = () => JSON.stringify({ role: "executor", status: "failed", from: "not-a-date", to: "2026-12-15" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "executor", status: "failed", from: "", to: "2026-12-15" });
  });

  it("loadFilters rejects from/to with extra time or timezone info", () => {
    const get = () => JSON.stringify({ from: "2026-12-01T00:00:00Z", to: "2026-12-15 10:00" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "", from: "", to: "" });
  });

  it("loadFilters returns all valid fields when stored value is correct", () => {
    const get = () => JSON.stringify({ role: "code-reviewer", status: "running", from: "2026-12-01", to: "2026-12-15" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "code-reviewer", status: "running", from: "2026-12-01", to: "2026-12-15" });
  });

  it("loadFilters ignores extra fields in the stored object", () => {
    const get = () => JSON.stringify({ role: "executor", status: "failed", from: "", to: "", extra: "ignored" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "executor", status: "failed", from: "", to: "" });
  });

  it("loadFilters handles partial stored objects", () => {
    const get = () => JSON.stringify({ role: "executor" });
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "executor", status: "", from: "", to: "" });
  });

  it("saveFilters writes the four fields as JSON under runs:filters", () => {
    const calls = [];
    const set = (key, value) => calls.push([key, value]);
    saveFilters({ role: "executor", status: "failed", from: "2026-12-01", to: "2026-12-15" }, set);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("runs:filters");
    expect(JSON.parse(calls[0][1])).toEqual({ role: "executor", status: "failed", from: "2026-12-01", to: "2026-12-15" });
  });

  it("saveFilters handles empty strings as empty strings, not falsy values", () => {
    const calls = [];
    const set = (key, value) => calls.push([key, value]);
    saveFilters({ role: "", status: "", from: "", to: "" }, set);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0][1])).toEqual({ role: "", status: "", from: "", to: "" });
  });

  it("saveFilters swallows errors from storage", () => {
    const set = () => { throw new Error("storage full"); };
    expect(() => saveFilters({ role: "executor", status: "", from: "", to: "" }, set)).not.toThrow();
  });

  it("account switching: different setNamespace values in one run store and load separately", () => {
    const storage = new Map();
    let currentNs = "ns1";
    const get = (key) => storage.get(`${currentNs}:${key}`) || null;
    const set = (key, value) => storage.set(`${currentNs}:${key}`, value);

    // Save filters for account 1
    saveFilters({ role: "executor", status: "failed", from: "", to: "" }, set);
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "executor", status: "failed", from: "", to: "" });

    // Switch to account 2
    currentNs = "ns2";
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "", status: "", from: "", to: "" });

    // Save different filters for account 2
    saveFilters({ role: "code-reviewer", status: "running", from: "2026-01-01", to: "2026-01-31" }, set);
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "code-reviewer", status: "running", from: "2026-01-01", to: "2026-01-31" });

    // Switch back to account 1
    currentNs = "ns1";
    expect(loadFilters(ROLE_OPTIONS, get)).toEqual({ role: "executor", status: "failed", from: "", to: "" });
  });

  it("round-trip: save and load returns the same filters", () => {
    const storage = new Map();
    const get = (key) => storage.get(`ns:${key}`) || null;
    const set = (key, value) => storage.set(`ns:${key}`, value);

    const original = { role: "product-owner", status: "pending", from: "2026-11-01", to: "2026-11-30" };
    saveFilters(original, set);
    const loaded = loadFilters(ROLE_OPTIONS, get);
    expect(loaded).toEqual(original);
  });

  it("empty state round-trip: save and load empty filters returns all four fields as empty", () => {
    const storage = new Map();
    const get = (key) => storage.get(`ns:${key}`) || null;
    const set = (key, value) => storage.set(`ns:${key}`, value);

    saveFilters({ role: "", status: "", from: "", to: "" }, set);
    const loaded = loadFilters(ROLE_OPTIONS, get);
    expect(loaded).toEqual({ role: "", status: "", from: "", to: "" });
  });
});

describe("loadRunsPage", () => {
  it("first page: one GET with limit=50 and no cursor", async () => {
    const get = fakeGet(() => LIST);
    const page = await loadRunsPage("", get);
    expect(get.calls).toEqual(["GET /api/v1/runs?limit=50"]);
    expect(page.rows).toHaveLength(1);
    expect(page.next).toBe(LIST.next_cursor);
  });

  it("Show more sends the cursor, and a repeated or empty cursor ends the list", async () => {
    const get = fakeGet(() => LIST); // the fixture server answers every cursor with the same page
    const page = await loadRunsPage(LIST.next_cursor, get);
    expect(get.calls[0]).toBe("GET /api/v1/runs?limit=50&cursor=" + encodeURIComponent(LIST.next_cursor));
    expect(page.next).toBe("");
    expect((await loadRunsPage("", fakeGet(() => ({ data: [], next_cursor: "" })))).next).toBe("");
    expect((await loadRunsPage("", fakeGet(() => ({ data: [], next_cursor: null })))).next).toBe("");
  });

  it("drops rows without a UUID id", async () => {
    const page = await loadRunsPage("", fakeGet(() => ({ data: [{ id: "x" }, LIST.data[0], null], next_cursor: "" })));
    expect(page.rows.map((r) => r.id)).toEqual([LIST.data[0].id]);
  });

  it("rejects when the request fails", async () => {
    await expect(loadRunsPage("", async () => { throw new Error("x"); })).rejects.toThrow();
  });

  // D#37 (issue #828) criterion 7: role/status, URL-encoded, after limit and cursor; omitted when All.
  it("sends role and status only when chosen, URL-encoded, after limit and cursor", async () => {
    const get = fakeGet(() => LIST);
    await loadRunsPage("", get);
    expect(get.calls[0]).toBe("GET /api/v1/runs?limit=50"); // All/All: today's exact URL
    await loadRunsPage("", get, undefined, { role: "code-reviewer" });
    expect(get.calls[1]).toBe("GET /api/v1/runs?limit=50&role=code-reviewer");
    await loadRunsPage("", get, undefined, { status: "killed_spend" });
    expect(get.calls[2]).toBe("GET /api/v1/runs?limit=50&status=killed_spend");
    await loadRunsPage("cur sor", get, undefined, { role: "code reviewer" });
    expect(get.calls[3]).toBe("GET /api/v1/runs?limit=50&cursor=cur%20sor&role=code%20reviewer");
    await loadRunsPage("", get, undefined, { role: "executor", status: "running" });
    expect(get.calls[4]).toBe("GET /api/v1/runs?limit=50&role=executor&status=running");
  });

  // issue #976 criterion 13: from/to sent only when chosen, URL-encoded, after role and status.
  it("sends from and to only when chosen, URL-encoded, after role and status", async () => {
    const get = fakeGet(() => LIST);
    await loadRunsPage("", get, undefined, { from: "2026-12-01" });
    expect(get.calls[0]).toBe("GET /api/v1/runs?limit=50&from=2026-12-01");
    await loadRunsPage("", get, undefined, { to: "2026-12-15" });
    expect(get.calls[1]).toBe("GET /api/v1/runs?limit=50&to=2026-12-15");
    await loadRunsPage("", get, undefined, { role: "executor", status: "running", from: "2026-12-01", to: "2026-12-15" });
    expect(get.calls[2]).toBe("GET /api/v1/runs?limit=50&role=executor&status=running&from=2026-12-01&to=2026-12-15");
  });
});

describe("matchesFilters", () => {
  // D#37 (issue #828) criterion 8.
  it("is true when a filter is empty, true only on an exact match otherwise, and false when the run's field is missing or not a string", () => {
    const run = { role: "executor", status: "running" };
    expect(matchesFilters(run, { role: "", status: "" })).toBe(true);
    expect(matchesFilters(run, { role: "executor", status: "" })).toBe(true);
    expect(matchesFilters(run, { role: "", status: "running" })).toBe(true);
    expect(matchesFilters(run, { role: "executor", status: "running" })).toBe(true);
    expect(matchesFilters(run, { role: "code-reviewer", status: "" })).toBe(false);
    expect(matchesFilters(run, { role: "", status: "failed" })).toBe(false);
    expect(matchesFilters({ role: 5, status: "running" }, { role: "executor", status: "" })).toBe(false);
    expect(matchesFilters({ status: "running" }, { role: "executor", status: "" })).toBe(false);
    expect(matchesFilters({ role: "executor" }, { role: "", status: "running" })).toBe(false);
    expect(matchesFilters({}, {})).toBe(true);
  });

  // issue #976 criterion 16: the created_at window, half-open [from, to), to's bare date covering the whole UTC day.
  it("a from/to window keeps only a run whose created_at falls inside it", () => {
    const run = (at) => ({ role: "executor", status: "running", created_at: at });
    expect(matchesFilters(run("2026-12-01T00:00:00.000Z"), { from: "2026-12-01", to: "2026-12-15" })).toBe(true);
    expect(matchesFilters(run("2026-12-15T23:59:59.999Z"), { from: "2026-12-01", to: "2026-12-15" })).toBe(true); // to's bare date covers the whole UTC day
    expect(matchesFilters(run("2026-11-30T23:59:59.999Z"), { from: "2026-12-01", to: "2026-12-15" })).toBe(false);
    expect(matchesFilters(run("2026-12-16T00:00:00.000Z"), { from: "2026-12-01", to: "2026-12-15" })).toBe(false);
    expect(matchesFilters(run("2026-12-05T00:00:00.000Z"), { from: "2026-12-01", to: "" })).toBe(true);
    expect(matchesFilters(run("2025-01-01T00:00:00.000Z"), { from: "2026-12-01", to: "" })).toBe(false);
    expect(matchesFilters({ role: "executor", status: "running" }, { from: "2026-12-01", to: "" })).toBe(false); // no created_at
    expect(matchesFilters(run("not-a-date"), { from: "2026-12-01", to: "" })).toBe(false);
  });
});

describe("exportRunsUrl", () => {
  // issue #976 criterion 15: the Download control's href, role/status/from/to only when chosen, never a download= attribute (that is set by the caller, never here).
  it("builds /api/v1/runs/export with only the filters chosen, role and status before from and to", () => {
    expect(exportRunsUrl({})).toBe("/api/v1/runs/export");
    expect(exportRunsUrl({ role: "", status: "", from: "", to: "" })).toBe("/api/v1/runs/export");
    expect(exportRunsUrl({ from: "2026-12-01", to: "2026-12-15" })).toBe("/api/v1/runs/export?from=2026-12-01&to=2026-12-15");
    expect(exportRunsUrl({ role: "code reviewer", status: "running", from: "2026-12-01", to: "2026-12-15" })).toBe(
      "/api/v1/runs/export?role=code%20reviewer&status=running&from=2026-12-01&to=2026-12-15"
    );
  });
});

describe("loadRunEvents", () => {
  it("the fixture is one page with an empty cursor: one request, not capped", async () => {
    const get = fakeGet(() => EVENTS);
    const out = await loadRunEvents(ID, get);
    expect(get.calls).toEqual([`GET /api/v1/runs/${ID}/events?limit=200`]);
    expect(out.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(out.capped).toBe(false);
  });

  it("follows next_cursor across pages and stops at a short page", async () => {
    const get = fakeGet(source(450));
    const out = await loadRunEvents(ID, get);
    expect(out.events).toHaveLength(450);
    expect(get.calls).toHaveLength(3);
    expect(get.calls[1]).toContain("cursor=200");
    expect(out.capped).toBe(false);
  });

  it("an empty page stops the loop even though its cursor is resumable", async () => {
    const get = fakeGet(source(400)); // two full pages, then an empty third
    const out = await loadRunEvents(ID, get);
    expect(out.events).toHaveLength(400);
    expect(get.calls).toHaveLength(3);
  });

  it("caps at 2,000 events and reports it only when more exist", async () => {
    const over = fakeGet(source(EVENT_CAP + 1));
    const out = await loadRunEvents(ID, over);
    expect(out.events).toHaveLength(EVENT_CAP);
    expect(out.capped).toBe(true);
    const exact = await loadRunEvents(ID, fakeGet(source(EVENT_CAP)));
    expect(exact.events).toHaveLength(EVENT_CAP);
    expect(exact.capped).toBe(false);
  });

  it("a cursor that never moves ends the loop", async () => {
    const stuck = fakeGet(() => ({ data: source(400)("limit=200").data, next_cursor: "same" }));
    const out = await loadRunEvents(ID, stuck);
    expect(out.events.length).toBeLessThanOrEqual(400);
    expect(stuck.calls.length).toBeLessThanOrEqual(3);
  });
});

describe("loadRunDetail", () => {
  it("one GET for the run and the paged events", async () => {
    const get = fakeGet((url) => (url.includes("/events") ? EVENTS : RUN));
    const d = await loadRunDetail(ID, get);
    expect(get.calls.filter((c) => c === `GET /api/v1/runs/${ID}`)).toHaveLength(1);
    expect(get.calls.filter((c) => c.includes("/events"))).toHaveLength(1);
    expect(d.run.id).toBe(ID);
    expect(d.events).toHaveLength(9);
  });

  it("rejects when either request fails", async () => {
    await expect(loadRunDetail(ID, fakeGet((url) => { if (url.includes("/events")) throw new Error("x"); return RUN; }))).rejects.toThrow();
    await expect(loadRunDetail(ID, fakeGet((url) => { if (!url.includes("/events")) throw new Error("x"); return EVENTS; }))).rejects.toThrow();
  });
});

describe("WS-F2c", () => {
  it("clamps a list page to the requested limit before it is stored", async () => {
    const data = Array.from({ length: 60 }, (_, i) => ({ ...LIST.data[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const page = await loadRunsPage("", fakeGet(() => ({ data, next_cursor: "" })));
    expect(page.rows).toHaveLength(LIST_LIMIT);
    expect(page.rows[49].id).toBe(data[49].id);
  });

  it("once the run read fails, no new events page starts", async () => {
    const calls = [];
    const get = async (method, url) => {
      calls.push(url);
      if (!url.includes("/events")) throw new Error("404");
      await new Promise((r) => setTimeout(r, 5)); // the run read fails while this page is in flight
      return source(450)(url);
    };
    await expect(loadRunDetail(ID, get)).rejects.toThrow("404");
    await new Promise((r) => setTimeout(r, 40));
    expect(calls.filter((u) => u.includes("/events"))).toHaveLength(1); // the in-flight one; its result is dropped
  });

  it("a caller's abort reaches the events loop too", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(loadRunEvents(ID, fakeGet(source(450)), ac.signal)).rejects.toThrow();
  });
});

describe("small helpers", () => {
  it("formatUsd: two places, an em dash for null, four places for a fraction of a cent", () => {
    expect(formatUsd(1.25)).toBe("$1.25");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0034)).toBe("$0.0034");
    expect(formatUsd(null)).toBe("—");
    expect(formatUsd(undefined)).toBe("—");
    expect(formatUsd("1")).toBe("—");
  });

  it("isUuid", () => {
    expect(isUuid(ID)).toBe(true);
    expect(isUuid("../x")).toBe(false);
    expect(isUuid(5)).toBe(false);
  });
});

// ── WS-F2b: the live helpers ───────────────────────────────────────────────
describe("isLiveStatus / isTruncated", () => {
  it("only pending and running open a stream; terminal and unknown statuses do not", () => {
    expect(["pending", "running"].every(isLiveStatus)).toBe(true);
    for (const s of ["succeeded", "failed", "cancelled", "timed_out", "killed_spend", "refused_spend", "killed_other", "weird", "", undefined]) expect(isLiveStatus(s)).toBe(false);
  });
  it("a truncated marker is exactly {truncated: true, original_bytes: N}", () => {
    expect(isTruncated({ truncated: true, original_bytes: 70000 })).toBe(true);
    for (const p of [{ truncated: true }, { truncated: true, original_bytes: "9" }, { truncated: "true", original_bytes: 9 }, { truncated: true, original_bytes: 9, x: 1 }, null, [], "s", undefined]) expect(isTruncated(p)).toBe(false);
  });
});

describe("loadRunEvent (the truncated-frame re-read)", () => {
  const full = { seq: 4, kind: "agent.output", at: "2026-09-18T12:00:00.000Z", payload: { text: "whole" } };
  it("reads one row after seq-1 and returns it when the seq matches", async () => {
    const get = fakeGet(() => ({ data: [full], next_cursor: "4" }));
    expect(await loadRunEvent(ID, 4, get)).toEqual(full);
    expect(get.calls).toEqual([`GET /api/v1/runs/${ID}/events?after_seq=3&limit=1`]);
  });
  it("is null for an empty page or a different seq, and rejects when the request fails", async () => {
    expect(await loadRunEvent(ID, 4, fakeGet(() => ({ data: [], next_cursor: "3" })))).toBeNull();
    expect(await loadRunEvent(ID, 4, fakeGet(() => ({ data: [{ ...full, seq: 5 }] })))).toBeNull();
    await expect(loadRunEvent(ID, 4, async () => { throw new Error("x"); })).rejects.toThrow();
  });
  it("loadRun is one GET of the run", async () => {
    const get = fakeGet(() => RUN);
    expect((await loadRun(ID, get)).id).toBe(RUN.id);
    expect(get.calls).toEqual([`GET /api/v1/runs/${ID}`]);
  });
});

describe("row helpers", () => {
  const a = { id: "a", status: "running" }, b = { id: "b", status: "running" };
  it("upsertRow replaces a row where it is, or adds the run at the top; the input is untouched", () => {
    const rows = [a, b];
    expect(upsertRow(rows, { id: "b", status: "succeeded" })).toEqual([a, { id: "b", status: "succeeded" }]);
    expect(upsertRow(rows, { id: "c" })).toEqual([{ id: "c" }, a, b]);
    expect(rows).toEqual([a, b]);
  });

  // issue #976 criterion 17: with a window set, an absent run is inserted at its (created_at, id) descending position, never prepended.
  describe("upsertRow with a window set", () => {
    const r1 = { id: "zzzz", created_at: "2026-12-10T00:00:00.000Z" };
    const r2 = { id: "aaaa", created_at: "2026-12-05T00:00:00.000Z" };
    const rows = [r1, r2];

    it("replaces a listed row in place, same as with no window", () => {
      expect(upsertRow(rows, { id: "zzzz", created_at: "2026-12-10T00:00:00.000Z", status: "succeeded" }, true, false))
        .toEqual([{ ...r1, status: "succeeded" }, r2]);
    });

    it("inserts an absent run at its descending (created_at, id) position, not at the top", () => {
      const mid = { id: "mmmm", created_at: "2026-12-07T00:00:00.000Z" };
      expect(upsertRow(rows, mid, true, false)).toEqual([r1, mid, r2]);
    });

    it("ties on created_at break by id, descending", () => {
      const tie = { id: "bbbb", created_at: "2026-12-05T00:00:00.000Z" }; // newer id than r2's "aaaa"
      expect(upsertRow(rows, tie, true, false)).toEqual([r1, tie, r2]);
    });

    it("is dropped when it sorts after the last loaded row while a next cursor remains: it belongs to a page not yet loaded", () => {
      const older = { id: "0000", created_at: "2026-12-01T00:00:00.000Z" };
      expect(upsertRow(rows, older, true, true)).toEqual(rows);
    });

    it("is appended at the end when it sorts after the last loaded row and there is no next cursor", () => {
      const older = { id: "0000", created_at: "2026-12-01T00:00:00.000Z" };
      expect(upsertRow(rows, older, true, false)).toEqual([r1, r2, older]);
    });

    it("with no window, still prepends regardless of hasNext", () => {
      const newRun = { id: "new", created_at: "2026-12-20T00:00:00.000Z" };
      expect(upsertRow(rows, newRun, false, true)).toEqual([newRun, r1, r2]);
    });
  });
  it("mergeFirstPage puts the fresh page on top and keeps rows Show more had added", () => {
    const fresh = [{ id: "n" }, { id: "a", status: "succeeded" }];
    expect(mergeFirstPage([a, b, { id: "z" }], fresh)).toEqual([{ id: "n" }, { id: "a", status: "succeeded" }, b, { id: "z" }]);
  });
});

describe("coalesce", () => {
  afterEach(() => vi.useRealTimers());
  it("5 triggers in 1 s run the function twice; a later trigger starts a new window", () => {
    vi.useFakeTimers();
    const fn = vi.fn(), go = coalesce(fn, 1000);
    for (let i = 0; i < 5; i++) { go(); vi.advanceTimersByTime(150); }
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(2);
    go();
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it("cancel() drops the pending trailing run", () => {
    vi.useFakeTimers();
    const fn = vi.fn(), go = coalesce(fn, 1000);
    go(); go(); go.cancel(); vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("watchAccount", () => {
  const UUID = "3f2b8c1e-0000-4000-8000-000000000009";
  /** A live stand-in that keeps the handlers so a test can fire them. */
  function fakeLive() {
    const l = { subs: new Map(), refresh: new Set() };
    l.on = (t, h) => { l.subs.set(t, (l.subs.get(t) || new Set()).add(h)); return () => l.subs.get(t).delete(h); };
    l.onRefresh = (h) => { l.refresh.add(h); return () => l.refresh.delete(h); };
    l.fire = (dto) => (l.subs.get(dto.type) || []).forEach((h) => h(dto));
    return l;
  }
  it("run.status_changed passes the run id when it is a UUID; anything else is ignored", () => {
    const live = fakeLive(), onStatus = vi.fn();
    watchAccount({ onStatus, onRefresh: () => {} }, live);
    live.fire({ type: "run.status_changed", data: { runId: UUID } });
    for (const runId of ["x", "a/b?c", "", 7, null, undefined, "3f2b8c1e-0000-4000-8000-00000000000g"]) live.fire({ type: "run.status_changed", data: { runId } });
    live.fire({ type: "run.status_changed" });
    live.fire({ type: "run.status_changed", data: null });
    expect(onStatus.mock.calls).toEqual([[UUID]]);
  });
  it("a refresh reaches the app's handler; the unsubscribe drops both subscriptions", () => {
    const live = fakeLive(), onStatus = vi.fn(), refresh = vi.fn();
    const off = watchAccount({ onStatus, onRefresh: refresh }, live);
    live.refresh.forEach((h) => h());
    expect(refresh).toHaveBeenCalledTimes(1);
    off();
    live.refresh.forEach((h) => h());
    live.fire({ type: "run.status_changed", data: { runId: UUID } });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onStatus).not.toHaveBeenCalled();
  });
  it("20 subscribe/unsubscribe cycles leave the shell live client's subscriberCount at its baseline", () => {
    const live = createLive({ win: { addEventListener() {}, removeEventListener() {} }, doc: null, fetch: async () => ({ status: 500 }), locks: undefined, BroadcastChannel: undefined });
    const base = live.subscriberCount();
    for (let i = 0; i < 20; i++) {
      const off = watchAccount({ onStatus() {}, onRefresh() {} }, live);
      expect(live.subscriberCount()).toBe(base + 2);
      off();
      expect(live.subscriberCount()).toBe(base);
    }
  });
});
